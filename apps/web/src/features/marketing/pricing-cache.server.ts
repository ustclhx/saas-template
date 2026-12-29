import type { Database } from '@saas/db'
import type { KeyValueStore } from '@saas/platform'
import { log } from '@saas/shared/log'
import type { WebRuntime } from '../../server/runtime.ts'
import { type PricingCatalog, pricingKind } from './pricing-data.ts'
import { PROJECT_PRICING_KIND } from './pricing-kind.project.ts'
import { readPricingCatalog } from './pricing-read.ts'

/**
 * 共享缓存键。条目格式与上一版相同（目录 + fetchedAt）：滚动发布期间新旧实例读写同一份，
 * 上一版写入的条目若带 `version` 字段，新实例忽略它。
 */
export const PRICING_CACHE_KEY = 'pricing:catalog:v1'
const MEMORY_TTL_MS = 60_000
const CACHE_TIMEOUT_MS = 500
/**
 * 目录读库满这么久后，下一次访问才在后台重读。定价页由服务端渲染，爬虫每次访问都可能触发重读：
 * 间隔要远大于数据库的缩容等待（平台默认 5 分钟），否则爬虫会让数据库一直醒着（production-neon §4）。
 * 后台保存套餐会立即刷新，不受它影响；用脚本直接改库的，到后台保存一次即可，否则满这么久后由下一次访问触发刷新。
 */
export const CATALOG_REFRESH_MS = 60 * 60_000
/**
 * 本实例还没有任何正式目录时，一次取目录最多等这么久（从开始取目录算起，含读共享缓存）：等到了，价格随 HTML 返回，
 * 不执行脚本的爬虫也看得到；等不到就给加载态，读库继续在后台完成并写缓存。手上有目录（哪怕较旧）时从不等。
 */
export const CATALOG_WAIT_MS = 3000
/** 等待时隔这么久看一次目录到了没有。不等别的请求的 Promise：Workers 不允许跨请求共用 I/O */
const WAIT_STEP_MS = 25
/** 后台刷新失败后，同一实例至少隔这么久才再查库（冷库、数据库不可达时不按请求频率唤醒数据库） */
export const REFRESH_RETRY_MS = 60_000
/**
 * 管理员保存后，再隔这么久从业务库重读一次并写入（确认写），纠正保存前已经开始、保存后才写回的旧刷新。
 * 旧刷新从开始读库到发出共享写入最多：读库截止 5 秒（PRICING_READ_TIMEOUT_MS，超时的结果作废）
 * + 读共享副本截止 0.5 秒；共享写入只发一次、不重放（`retry: false`），本实例最多再等 0.5 秒，合计 6 秒。
 * 余下约 4 秒留给已发出的那次写入在存储端完成。Workers 的 waitUntil 在响应后还能运行 30 秒
 * （https://developers.cloudflare.com/workers/runtime-apis/context/#waituntil ，2026-12-13 核对），10 秒在其内；
 * Node 自托管的后台任务没有时限，停机排空时最多等 30 秒（@saas/platform/node createNodeBackgroundTasks）。
 */
export const ADMIN_CONFIRM_DELAY_MS = 10_000

export interface PricingCacheEntry {
  readonly catalog: PricingCatalog
  /**
   * 这次从业务库（不经查询缓存）读库开始的时间：拿到连接、开启只读事务后、第一条查询前记（readPricingCatalog 的 started），
   * 用它比较新旧。它是近似排序：记时与数据库确定快照之间还隔一次往返，两次读取几乎同时开始时先后可能相反，
   * 较新的结果被当作较旧而不写共享缓存。管理员保存另有确认写；直接改库（SQL、同步脚本，不经后台保存）
   * 遇到并发读库时，更新可能多等一轮成功刷新。
   */
  readonly fetchedAt: number
}

/** 读库函数：读库开始（拿到连接、开启事务后、第一条查询前）时调用 started。 */
export type PricingLoader = (started: () => void) => Promise<PricingCatalog>

function newer(a: PricingCacheEntry | undefined, b: PricingCacheEntry | undefined) {
  if (!a) return b
  if (!b) return a
  return b.fetchedAt > a.fetchedAt ? b : a
}

/** 读取不能拖住首屏，写入也不能无限占用实例的刷新标记。 */
async function cacheOperation<T>(operation: 'read' | 'write', run: () => Promise<T>) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      run(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Pricing cache timeout')), CACHE_TIMEOUT_MS)
      }),
    ])
  } catch (error) {
    log.warn('pricing.cache_unavailable', { operation, error })
    return undefined
  } finally {
    clearTimeout(timer)
  }
}

async function readShared(cache: KeyValueStore) {
  const entry = await cacheOperation('read', () =>
    cache.get<PricingCacheEntry>(PRICING_CACHE_KEY, 'json'),
  )
  // 只取目录与时间：上一版条目里的其他字段（如 version）不再使用
  return entry && { catalog: entry.catalog, fetchedAt: entry.fetchedAt }
}

type PricingCacheRuntime = Pick<WebRuntime, 'cache' | 'db' | 'background'>

/**
 * 只跨请求保存普通数据和刷新状态，不能复用 Worker 的数据库客户端或 I/O Promise。
 *
 * 新旧只看 fetchedAt（读库开始时间，见 PricingCacheEntry，近似排序）：读者在本地与共享副本之间取较新的一份，
 * 读路径从不写共享缓存。刷新（后台到期刷新、管理员保存后）读库一次、读一次共享副本比较，
 * 共享副本不比自己新就写一次（内容没变也写，成功核验同样推后下一次刷新）；写入只发一次、不重放。
 *
 * KV 没有比较后写入：两个刷新几乎同时进行时，开始得早的一方可能在开始得晚的一方之后写入，共享副本回到它的目录。
 * 持有较新目录的实例按取新规则继续用自己的。共享副本由之后第一次写入成功的刷新纠正：
 * 管理员保存触发的刷新另有约 10 秒后的确认写（ADMIN_CONFIRM_DELAY_MS，确认写成功且已发出的旧写入已结束时纠正，
 * 否则由下一次成功刷新恢复）；后台刷新在某个实例收到请求、
 * 且它手上的目录已读库满 CATALOG_REFRESH_MS 时触发，需要读库成功、写入成功（未被限流）。
 * 写入后各地读到新值还要经过 KV 的传播时间，传播前刚读到旧副本的实例还会把它在内存里留最多 60 秒（MEMORY_TTL_MS）。
 * 期间只持有旧副本的实例显示较旧的目录；结账始终以服务端实时价格为准。
 * fetchedAt 是各实例的墙钟，比较依赖实例间时钟大致同步（偏差远小于两次刷新的间隔）。
 */
export function createPricingCache(
  now = Date.now,
  readCatalog: (db: Database, started: () => void) => Promise<PricingCatalog> = readPricingCatalog,
) {
  let local: PricingCacheEntry | undefined
  let expiresAt = 0
  let refreshing = false
  let refreshStartedAt = 0
  let retryAt = 0

  /** 读库一次并与共享副本比较；共享副本不比这次读取新时写一次共享缓存。 */
  async function refresh(cache: KeyValueStore, load: PricingLoader) {
    const requested = now()
    let started: number | undefined
    let fresh: PricingCacheEntry
    try {
      const catalog = await load(() => {
        started ??= now()
      })
      // 读库函数没报告开始时间时退回到发起读取的时间（更早，只会让这次结果更容易被当作较旧）
      fresh = { catalog, fetchedAt: started ?? requested }
    } catch (error) {
      retryAt = now() + REFRESH_RETRY_MS
      log.warn('pricing.database_unavailable', { error })
      return
    }
    retryAt = 0
    // 定价页在目录到达前按项目常量显示标题：与实际套餐不一致时标题会先错后变，提示改常量
    const actual = pricingKind(fresh.catalog.plans)
    if (actual && actual !== PROJECT_PRICING_KIND)
      log.warn('pricing.kind_mismatch', {
        configured: PROJECT_PRICING_KIND,
        actual,
        message: '请把 pricing-kind.project.ts 的 PROJECT_PRICING_KIND 改成实际的套餐类型',
      })
    local = newer(local, fresh)
    expiresAt = now() + MEMORY_TTL_MS
    const shared = await readShared(cache)
    // 读不到共享副本就无法比较，不盲写
    if (shared === undefined) return
    if (shared) local = newer(local, shared)
    if (!shared || fresh.fetchedAt >= shared.fetchedAt)
      await cacheOperation('write', () =>
        cache.put(PRICING_CACHE_KEY, JSON.stringify(fresh), { retry: false }),
      )
  }

  /**
   * 管理员保存提交后调用：立即刷新写入一次，再在后台约 10 秒后重读并写一次（确认写），
   * 纠正保存前已开始、保存后才写回的旧后台刷新。没有后台任务能力时只做立即刷新。
   */
  async function refreshAfterSave(
    runtime: Pick<WebRuntime, 'cache' | 'background'>,
    load: PricingLoader,
    delay: (ms: number) => Promise<void> = (ms) =>
      new Promise((resolve) => setTimeout(resolve, ms)),
  ) {
    await refresh(runtime.cache, load)
    runtime.background?.waitUntil(
      delay(ADMIN_CONFIRM_DELAY_MS).then(() => refresh(runtime.cache, load)),
    )
  }

  /**
   * 等正在进行的读库给出第一份目录。并发请求等的是同一次读库；截止时间也不晚于那次读库开始后 CATALOG_WAIT_MS，
   * 所以读库一直挂着时，后来的请求不会各自再等满一轮。
   */
  async function waitForCatalog(requested: number) {
    const deadline = Math.min(requested, refreshStartedAt) + CATALOG_WAIT_MS
    for (let left = deadline - now(); !local && refreshing && left > 0; left = deadline - now())
      await new Promise((resolve) => setTimeout(resolve, Math.min(WAIT_STEP_MS, left)))
  }

  /**
   * 返回当前最新的目录。本实例没有任何目录、共享缓存也没有或读不到时，等正在进行的读库（最多 CATALOG_WAIT_MS），
   * 仍没有才返回 `snapshot`；读库失败后的 REFRESH_RETRY_MS 内不读库，也就不等。
   * `refresh: false`（水合后的快重读）只查内存与共享缓存，不调度读库也不等。
   * 没有目录时不占用内存有效期，下一次请求仍会读共享缓存，另一实例写好的目录随时可见。
   */
  async function read(
    runtime: PricingCacheRuntime,
    snapshot: PricingCatalog,
    { refresh: mayRefresh = true }: { refresh?: boolean } = {},
  ): Promise<PricingCatalog> {
    if (local && now() < expiresAt) return local.catalog
    const requested = now()
    const shared = await readShared(runtime.cache)
    local = newer(local, shared ?? undefined)
    const time = now()
    const due = !local || time >= local.fetchedAt + CATALOG_REFRESH_MS
    // 临近刷新时间时缩短内存有效期，避免再多等一分钟。
    if (local)
      expiresAt = due
        ? time + MEMORY_TTL_MS
        : Math.min(time + MEMORY_TTL_MS, local.fetchedAt + CATALOG_REFRESH_MS)
    if (mayRefresh && due && !refreshing && time >= retryAt && runtime.background) {
      refreshing = true
      refreshStartedAt = time
      runtime.background.waitUntil(
        refresh(runtime.cache, (started) => readCatalog(runtime.db, started)).finally(() => {
          refreshing = false
        }),
      )
    }
    if (mayRefresh && !local) await waitForCatalog(requested)
    return local?.catalog ?? snapshot
  }

  return { read, refresh, refreshAfterSave }
}

export const pricingCache = createPricingCache()

import type { Database } from '@saas/db'
import type { KeyValueStore } from '@saas/platform'
import { log } from '@saas/shared/log'
import type { WebRuntime } from '../../server/runtime.ts'
import type { PricingCatalog } from './pricing-data.ts'
import { readPricingCatalog, type VersionedPricingCatalog } from './pricing-read.ts'

/**
 * 共享缓存键。条目格式升级为带 `version` 后仍用同一个键：滚动发布期间新旧实例读写同一份，
 * 旧实例写入的条目没有 `version`，新实例把它当作最旧的版本（见 isNewerEntry）。
 */
export const PRICING_CACHE_KEY = 'pricing:catalog:v1'
const MEMORY_TTL_MS = 60_000
const CACHE_TIMEOUT_MS = 500
export const CATALOG_REFRESH_MS = 5 * 60_000
/** 后台刷新失败后，同一实例至少隔这么久才再查库（冷库、数据库不可达时不按请求频率唤醒数据库） */
export const REFRESH_RETRY_MS = 60_000
/**
 * 版本倒退的判定：较低版本的读取比较高版本的读取晚开始这么久以上，只能是数据库回到了更早的状态
 * （时间点恢复、换库），这时以较晚的读取为准，否则共享缓存里的旧高版本会一直赢。
 * 数据库快照随时间单调推进，正常运行时不会出现；墙钟只用于这项判定，余量远大于实例间的时钟偏差。
 */
export const VERSION_RESET_MS = 10 * 60_000

export interface PricingCacheEntry {
  readonly catalog: PricingCatalog
  /** 数据库快照版本（pricing-read.ts）；旧版本实例写入的条目没有 */
  readonly version?: string
  /** 这次读库开始的墙钟时间：只用于安排刷新与版本倒退判定，不用来比较数据新旧 */
  readonly fetchedAt: number
}

function parseVersion(version: string): { xmax: bigint; running: number } | undefined {
  const [, xmax, xip = ''] = version.split(':')
  if (!xmax || !/^\d+$/.test(xmax)) return undefined
  return { xmax: BigInt(xmax), running: xip ? xip.split(',').length : 0 }
}

/**
 * 比较两个快照版本：> 0 表示 a 更新。快照 xmax 随时间只增不减（64 位事务号，不回绕）；xmax 相同时，
 * 较晚的快照里仍在进行的事务只会更少（新事务的号都 ≥ xmax），所以进行中的事务越少越新。
 * 两项都相同的快照看到的已提交数据相同。没有版本（旧格式）视为最旧。
 */
export function compareCatalogVersions(a: string | undefined, b: string | undefined): number {
  const left = a === undefined ? undefined : parseVersion(a)
  const right = b === undefined ? undefined : parseVersion(b)
  if (!left || !right) return (left ? 1 : 0) - (right ? 1 : 0)
  if (left.xmax !== right.xmax) return left.xmax > right.xmax ? 1 : -1
  return right.running - left.running
}

/** a 是否比 b 新：先比版本；数据库版本倒退时以较晚的读取为准；都没有版本时按旧规则比读取时间。 */
export function isNewerEntry(a: PricingCacheEntry, b: PricingCacheEntry): boolean {
  const order = compareCatalogVersions(a.version, b.version)
  if (order === 0)
    return a.version === undefined && b.version === undefined && a.fetchedAt > b.fetchedAt
  const versioned = a.version !== undefined && b.version !== undefined
  if (order < 0) return versioned && a.fetchedAt - b.fetchedAt > VERSION_RESET_MS
  return !(versioned && b.fetchedAt - a.fetchedAt > VERSION_RESET_MS)
}

function newer(a: PricingCacheEntry | undefined, b: PricingCacheEntry | undefined) {
  if (!a) return b
  if (!b) return a
  return isNewerEntry(b, a) ? b : a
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

function readShared(cache: KeyValueStore) {
  return cacheOperation('read', () => cache.get<PricingCacheEntry>(PRICING_CACHE_KEY, 'json'))
}

type PricingCacheRuntime = Pick<WebRuntime, 'cache' | 'db' | 'background'>

/**
 * 只跨请求保存普通数据和刷新状态，不能复用 Worker 的数据库客户端或 I/O Promise。
 *
 * 新旧判断只看数据库快照版本：读者在本地与共享副本之间取较新的一份，读路径从不写共享缓存。
 * 刷新（后台到期刷新、管理员保存后）从不经查询缓存的业务库读一次，读一次共享副本比较，
 * 只在自己更新时写一次（每轮最多一次共享写入）。
 *
 * KV 没有比较后写入：两个刷新几乎同时进行时，读到较旧快照的一方可能在较新的一方之后写入，共享副本回到较旧的
 * 目录。持有较新目录的实例按取新规则继续用自己的；共享副本在之后第一次成功写入的刷新时被纠正——
 * 该刷新在某个实例收到请求、且它手上的目录（取本地与共享中较新的）已读库满 CATALOG_REFRESH_MS 时触发，
 * 需要读库成功、共享写入成功（未被限流），写入后各地读到新值还要经过 KV 的传播时间。
 * 期间只持有旧副本的实例显示较旧的目录；结账始终以服务端实时价格为准。
 */
export function createPricingCache(
  now = Date.now,
  readCatalog: (db: Database) => Promise<VersionedPricingCatalog> = readPricingCatalog,
) {
  let local: PricingCacheEntry | undefined
  let expiresAt = 0
  let refreshing = false
  let retryAt = 0

  /** 读库一次并与共享副本比较；只在读到的目录比共享副本新时写一次共享缓存。 */
  async function refresh(cache: KeyValueStore, load: () => Promise<VersionedPricingCatalog>) {
    const fetchedAt = now()
    let fresh: PricingCacheEntry
    try {
      const { catalog, version } = await load()
      fresh = { catalog, version, fetchedAt }
    } catch (error) {
      retryAt = now() + REFRESH_RETRY_MS
      log.warn('pricing.database_unavailable', { error })
      return
    }
    retryAt = 0
    local = newer(local, fresh)
    expiresAt = now() + MEMORY_TTL_MS
    const shared = await readShared(cache)
    // 读不到共享副本就无法比较，不盲写
    if (shared === undefined) return
    if (shared) local = newer(local, shared)
    if (!shared || isNewerEntry(fresh, shared))
      await cacheOperation('write', () => cache.put(PRICING_CACHE_KEY, JSON.stringify(fresh)))
  }

  /**
   * 返回当前最新的目录；没有任何目录时返回 `snapshot`。`refresh: false`（水合后的快重读）只查内存与共享缓存，
   * 不调度读库。没有目录时不占用内存有效期，下一次请求仍会读共享缓存，另一实例写好的目录随时可见。
   */
  async function read(
    runtime: PricingCacheRuntime,
    snapshot: PricingCatalog,
    { refresh: mayRefresh = true }: { refresh?: boolean } = {},
  ): Promise<PricingCatalog> {
    if (local && now() < expiresAt) return local.catalog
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
      runtime.background.waitUntil(
        refresh(runtime.cache, () => readCatalog(runtime.db)).finally(() => {
          refreshing = false
        }),
      )
    }
    return local?.catalog ?? snapshot
  }

  return { read, refresh }
}

export const pricingCache = createPricingCache()

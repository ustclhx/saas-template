import type { KeyValueStore } from '@saas/platform'
import { log } from '@saas/shared/log'
import type { WebRuntime } from '../../server/runtime.ts'
import type { PricingCatalog } from './pricing-data.ts'
import { readPricingCatalog } from './pricing-read.ts'

export const PRICING_CACHE_KEY = 'pricing:catalog:v1'
const MEMORY_TTL_MS = 60_000
const CACHE_TIMEOUT_MS = 500
export const CATALOG_REFRESH_MS = 5 * 60_000
/**
 * 后台刷新经公开查询（Cloudflare 上是开启缓存的 Hyperdrive，max_age 60 秒）读库，读到的数据最多比开始时间早
 * 60 秒，所以目录按「开始时间 − 60 秒」记时间。管理员保存走业务库、按开始时间记，保存后 60 秒内开始的后台刷新
 * 即使读到缓存里的旧目录也排在它后面，不会盖掉它。
 */
export const PUBLIC_QUERY_MAX_AGE_MS = 60_000

interface Entry {
  catalog: PricingCatalog
  /** 目录数据不早于这个时间；比较新旧、计算刷新时间都按它 */
  fetchedAt: number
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
  return cacheOperation('read', () => cache.get<Entry>(PRICING_CACHE_KEY, 'json'))
}

/** 只跨请求保存普通数据和刷新状态，不能复用 Worker 的数据库客户端或 I/O Promise。 */
export function createPricingCache(now = Date.now) {
  let local: Entry | undefined
  let expiresAt = 0
  let refreshing: symbol | undefined

  async function refresh(
    cache: KeyValueStore,
    load: () => Promise<PricingCatalog>,
    source: 'background' | 'admin',
  ) {
    // 以查库开始时间判断先后，避免较慢的旧查询反而得到更新的时间戳。
    const startedAt = now()
    const fetchedAt = source === 'admin' ? startedAt : startedAt - PUBLIC_QUERY_MAX_AGE_MS
    const current = Symbol()
    refreshing = current
    try {
      const catalog = await load()
      if (current !== refreshing) return
      // 另一实例的管理员可能刚提交。无法核对共享版本时只更新本地，避免覆盖新目录。
      const shared = source === 'background' ? await readShared(cache) : null
      if (current !== refreshing) return
      expiresAt = startedAt + MEMORY_TTL_MS
      if (shared && shared.fetchedAt > fetchedAt) {
        local = shared
        return
      }
      const entry = { catalog, fetchedAt }
      local = entry
      if (shared !== undefined)
        await cacheOperation('write', () => cache.put(PRICING_CACHE_KEY, JSON.stringify(entry)))
    } catch (error) {
      log.warn('pricing.database_unavailable', { error })
    } finally {
      if (current === refreshing) refreshing = undefined
    }
  }

  async function read(
    runtime: Pick<WebRuntime, 'cache' | 'publicDb' | 'background'>,
    snapshot: PricingCatalog,
  ): Promise<PricingCatalog> {
    if (now() < expiresAt) return local?.catalog ?? snapshot
    const shared = await readShared(runtime.cache)
    // 等待共享缓存期间，其他请求可能已经补齐了目录。
    const time = now()
    if (time < expiresAt) return local?.catalog ?? snapshot
    // 按两份目录中较新的时间判断，避免共享副本滞后时每分钟都查库。
    if (shared && (!local || shared.fetchedAt >= local.fetchedAt)) local = shared
    else if (shared && local && runtime.background) {
      // 共享副本比本实例的旧：KV 没有比较后写入，并发刷新时较慢的旧目录可能盖掉了较新的，用本地目录补写回去。
      // 只在本地严格更新时写，多个实例各自补写也只会收敛到最新的一份。
      const newer = local
      runtime.background.waitUntil(
        cacheOperation('write', () => runtime.cache.put(PRICING_CACHE_KEY, JSON.stringify(newer))),
      )
    }
    const catalog = local?.catalog ?? snapshot
    expiresAt = time + MEMORY_TTL_MS
    if (shared && local && time < local.fetchedAt + CATALOG_REFRESH_MS) {
      // 临近刷新时间时缩短内存有效期，避免再多等一分钟。
      expiresAt = Math.min(expiresAt, local.fetchedAt + CATALOG_REFRESH_MS)
    } else if (!refreshing && runtime.background) {
      runtime.background.waitUntil(
        refresh(runtime.cache, () => readPricingCatalog(runtime.publicDb), 'background'),
      )
    }
    return catalog
  }

  return { read, refresh }
}

export const pricingCache = createPricingCache()

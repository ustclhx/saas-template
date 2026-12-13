import type { KeyValueStore } from '@saas/platform'
import { log } from '@saas/shared/log'
import type { WebRuntime } from '../../server/runtime.ts'
import type { PricingCatalog } from './pricing-data.ts'
import { readPricingCatalog } from './pricing-read.ts'

const CATALOG_KEY = 'pricing:catalog:v1'
const MEMORY_TTL_MS = 60_000
const CATALOG_REFRESH_MS = 5 * 60_000

interface Entry {
  catalog: PricingCatalog
  fetchedAt: number
}

/** 只跨请求保存普通数据和刷新状态，不能复用 Worker 的数据库客户端或 I/O Promise。 */
export function createPricingCache(now = Date.now) {
  let local: Entry | undefined
  let expiresAt = 0
  let refreshing: symbol | undefined

  async function refresh(cache: KeyValueStore, load: () => Promise<PricingCatalog>) {
    // 管理员提交后发起的新读取优先，避免较早的后台查询完成后覆盖它。
    const current = Symbol()
    refreshing = current
    try {
      const catalog = await load()
      if (current !== refreshing) return
      local = { catalog, fetchedAt: now() }
      expiresAt = local.fetchedAt + MEMORY_TTL_MS
      try {
        await cache.put(CATALOG_KEY, JSON.stringify(local))
      } catch (error) {
        log.warn('pricing.cache_unavailable', { operation: 'write', error })
      }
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
    let shared: Entry | null = null
    try {
      shared = await runtime.cache.get<Entry>(CATALOG_KEY, 'json')
    } catch (error) {
      log.warn('pricing.cache_unavailable', { operation: 'read', error })
    }
    // 等待共享缓存期间，其他请求可能已经补齐了目录。
    if (now() < expiresAt) return local?.catalog ?? snapshot
    if (shared && (!local || shared.fetchedAt >= local.fetchedAt)) local = shared
    const catalog = local?.catalog ?? snapshot
    const time = now()
    expiresAt = time + MEMORY_TTL_MS
    if (shared && time < shared.fetchedAt + CATALOG_REFRESH_MS) {
      // 临近刷新时间时缩短内存有效期，避免再多等一分钟。
      expiresAt = Math.min(expiresAt, shared.fetchedAt + CATALOG_REFRESH_MS)
    } else if (!refreshing && runtime.background) {
      runtime.background.waitUntil(
        refresh(runtime.cache, () => readPricingCatalog(runtime.publicDb)),
      )
    }
    return catalog
  }

  return { read, refresh }
}

export const pricingCache = createPricingCache()

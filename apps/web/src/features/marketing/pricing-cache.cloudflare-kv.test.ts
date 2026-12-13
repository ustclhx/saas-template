import { createCloudflareKv } from '@saas/platform/cloudflare'
import { afterEach, expect, it, vi } from 'vitest'
import { createPricingCache, type PricingCacheEntry } from './pricing-cache.server.ts'
import type { PricingCatalog } from './pricing-data.ts'

// 生产接入的真实 Workers KV 适配器（带同键限流重放）与定价缓存一起测：目录写入只发一次，
// 已超时的旧目录不会在退避后被重放、盖掉之后写入的新目录（模板 0.22.0 审查 r2 第 1 项）。

const catalogOf = (name: string) =>
  ({ plans: [{ id: name, name }], prices: [] }) as unknown as PricingCatalog
const names = (entry: PricingCacheEntry | null) => entry?.catalog.plans[0]?.name

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

it('共享写入只尝试一次：真实 KV 适配器遇同键限流（429）不重放，超时的旧目录不会在新目录之后写入', async () => {
  vi.useFakeTimers()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  let value: string | null = null
  const puts: string[] = []
  let rateLimitFirst = true
  const binding = {
    get: vi.fn(async (_key: string, type?: 'json') =>
      value === null ? null : type === 'json' ? JSON.parse(value) : value,
    ),
    put: vi.fn(async (_key: string, next: string) => {
      puts.push(names(JSON.parse(next)) ?? '')
      if (rateLimitFirst) {
        rateLimitFirst = false
        throw new Error('KV PUT failed: 429 Too Many Requests')
      }
      value = next
    }),
    delete: vi.fn(),
  }
  const kv = createCloudflareKv(binding as unknown as KVNamespace)
  const stale = createPricingCache(Date.now)
  const fresh = createPricingCache(Date.now)
  // 旧刷新首次写入被限流
  await stale.refresh(kv, async () => catalogOf('old'))
  await vi.advanceTimersByTimeAsync(100)
  // 较新的刷新随后写入成功
  await fresh.refresh(kv, async () => catalogOf('new'))
  // 适配器若重放，会在退避（1 秒以上）后把旧目录再写一遍
  await vi.advanceTimersByTimeAsync(30_000)
  expect(puts).toEqual(['old', 'new'])
  expect(names(value === null ? null : JSON.parse(value))).toBe('new')
})

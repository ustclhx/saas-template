import type { Database } from '@saas/db'
import type { KeyValueStore } from '@saas/platform'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { examplePricingCatalog } from '../../../scripts/pricing-snapshot.ts'
import type { WebRuntime } from '../../server/runtime.ts'
import { readMarketingPricing } from './pricing.server.ts'
import { createPricingCache } from './pricing-cache.server.ts'

vi.mock('./pricing-snapshot.ts', async () => {
  const { examplePricingCatalog } = await import('../../../scripts/pricing-snapshot.ts')
  return { pricingSnapshot: examplePricingCatalog() }
})

const snapshot = examplePricingCatalog()
const catalog = { plans: snapshot.plans, prices: [] }
const key = 'pricing:catalog:v1'

function fixture(fetchedAt?: number) {
  const get = vi.fn().mockResolvedValue(fetchedAt === undefined ? null : { catalog, fetchedAt })
  const put = vi.fn()
  const cache: KeyValueStore = { get, put, delete: vi.fn() }
  const waitUntil = vi.fn<(task: Promise<unknown>) => void>()
  const orderBy = vi.fn().mockResolvedValue([])
  const select = vi.fn(() => ({ from: () => ({ where: () => ({ orderBy }) }) }))
  const publicDb = { select } as unknown as Database
  return { runtime: { cache, background: { waitUntil }, publicDb }, get, put, orderBy, waitUntil }
}

describe('公开定价目录', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('新鲜目录不查库，内存命中不读共享缓存，满 60 秒再读', async () => {
    let now = 0
    const cache = createPricingCache(() => now)
    const { runtime, get, waitUntil } = fixture(now)
    expect(await cache.read(runtime, snapshot)).toBe(catalog)
    now = 59_999
    expect(await cache.read(runtime, snapshot)).toBe(catalog)
    expect(get).toHaveBeenCalledTimes(1)
    now++
    await cache.read(runtime, snapshot)
    expect(get).toHaveBeenCalledTimes(2)
    expect(waitUntil).not.toHaveBeenCalled()
  })

  it('满 5 分钟立即返回旧目录，并发请求只调度一次后台刷新', async () => {
    let now = 299_999
    const cache = createPricingCache(() => now)
    const { runtime, waitUntil, put, orderBy } = fixture(0)
    await cache.read(runtime, snapshot)
    expect(waitUntil).not.toHaveBeenCalled()
    now++
    let finish!: (rows: never[]) => void
    orderBy.mockReturnValue(
      new Promise<never[]>((resolve) => {
        finish = resolve
      }),
    )
    expect(
      await Promise.all([cache.read(runtime, snapshot), cache.read(runtime, snapshot)]),
    ).toEqual([catalog, catalog])
    expect(waitUntil).toHaveBeenCalledTimes(1)
    expect(orderBy).toHaveBeenCalledTimes(2)
    finish([])
    await waitUntil.mock.calls[0]?.[0]
    const updated = { plans: [], prices: [] }
    expect(put).toHaveBeenCalledWith(key, JSON.stringify({ catalog: updated, fetchedAt: now }))
    expect(await cache.read(runtime, snapshot)).toEqual(updated)
  })

  it('查库失败时保留旧目录并在下一次检查时重试', async () => {
    let now = 300_000
    const cache = createPricingCache(() => now)
    const { runtime, waitUntil, put, orderBy } = fixture(0)
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    orderBy.mockRejectedValueOnce(new Error('offline'))
    expect(await cache.read(runtime, snapshot)).toBe(catalog)
    await expect(waitUntil.mock.calls[0]?.[0]).resolves.toBeUndefined()
    expect(put).not.toHaveBeenCalled()
    expect(await cache.read(runtime, snapshot)).toBe(catalog)
    now += 60_000
    await cache.read(runtime, snapshot)
    expect(waitUntil).toHaveBeenCalledTimes(2)
    await waitUntil.mock.calls[1]?.[0]
  })

  it('首次无缓存且两次查询均挂起时，页面在数据库超时前返回快照', async () => {
    vi.useFakeTimers()
    const { runtime, waitUntil, put, orderBy } = fixture()
    orderBy.mockReturnValue(new Promise(() => {}))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const result = await readMarketingPricing({
      ...runtime,
      config: { PAYMENT_MODE: 'test' } as WebRuntime['config'],
    })
    expect(result.plans).toEqual(snapshot.plans)
    expect(waitUntil).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls.flat().join(' ')).not.toContain('pricing.database_unavailable')
    await vi.advanceTimersByTimeAsync(3000)
    await expect(waitUntil.mock.calls[0]?.[0]).resolves.toBeUndefined()
    expect(warn.mock.calls.flat().join(' ')).toContain('pricing.database_unavailable')
    expect(put).not.toHaveBeenCalled()
  })
})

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

  it('较慢的后台查询不会覆盖另一实例刚写入的管理员目录', async () => {
    let now = 1000
    const first = createPricingCache(() => now)
    const second = createPricingCache(() => now)
    const { runtime, get, put, waitUntil } = fixture()
    put.mockImplementation((_key: string, value: string) =>
      get.mockResolvedValue(JSON.parse(value)),
    )
    let finish!: (value: typeof snapshot) => void
    const pending = new Promise<typeof snapshot>((resolve) => {
      finish = resolve
    })
    const old = first.refresh(runtime.cache, () => pending, 'background')
    now += 100
    await second.refresh(runtime.cache, async () => catalog, 'admin')
    expect(get).not.toHaveBeenCalled()
    now += 900
    finish(snapshot)
    await old
    expect(put).toHaveBeenCalledTimes(1)
    expect(await first.read(runtime, snapshot)).toEqual(catalog)
    now += 61_000
    expect(await second.read(runtime, snapshot)).toEqual(catalog)
    expect(waitUntil).not.toHaveBeenCalled()
  })

  it('共享副本滞后时按较新的本地目录计算刷新时间', async () => {
    let now = 300_000
    const cache = createPricingCache(() => now)
    const { runtime, waitUntil } = fixture(0)
    await cache.refresh(runtime.cache, async () => snapshot, 'admin')
    now += 60_000
    expect(await cache.read(runtime, catalog)).toEqual(snapshot)
    expect(waitUntil).not.toHaveBeenCalled()
  })

  it('共享读取挂起时 500 毫秒内返回快照，并调度后台刷新', async () => {
    vi.useFakeTimers()
    const { runtime, get, waitUntil, put } = fixture()
    const cache = createPricingCache()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    get.mockReturnValue(new Promise(() => {}))
    const result = cache.read(runtime, snapshot)
    await vi.advanceTimersByTimeAsync(500)
    expect(await result).toBe(snapshot)
    expect(waitUntil).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls.flat().join(' ')).toContain('pricing.cache_unavailable')
    // 写前复查同样会超时，无法确认共享版本时不能盲写。
    await vi.advanceTimersByTimeAsync(500)
    await waitUntil.mock.calls[0]?.[0]
    expect(put).not.toHaveBeenCalled()
  })

  it('共享写入挂起时记录告警并释放刷新标记，到期后可再次刷新', async () => {
    vi.useFakeTimers()
    const { runtime, waitUntil, put } = fixture()
    const cache = createPricingCache()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    put.mockReturnValueOnce(new Promise(() => {}))
    expect(await cache.read(runtime, snapshot)).toBe(snapshot)
    await vi.advanceTimersByTimeAsync(500)
    await expect(waitUntil.mock.calls[0]?.[0]).resolves.toBeUndefined()
    expect(warn.mock.calls.flat().join(' ')).toContain('pricing.cache_unavailable')
    await vi.advanceTimersByTimeAsync(300_000)
    await cache.read(runtime, snapshot)
    expect(waitUntil).toHaveBeenCalledTimes(2)
    await waitUntil.mock.calls[1]?.[0]
    expect(put).toHaveBeenCalledTimes(2)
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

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
    // 后台刷新经公开查询缓存读库，按开始时间减 60 秒记
    expect(put).toHaveBeenCalledWith(
      key,
      JSON.stringify({ catalog: updated, fetchedAt: now - 60_000 }),
    )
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

  it('共享副本滞后时按较新的本地目录计算刷新时间，不查库，只把本地目录补写回共享缓存', async () => {
    let now = 300_000
    const cache = createPricingCache(() => now)
    const { runtime, waitUntil, put, orderBy } = fixture(0)
    await cache.refresh(runtime.cache, async () => snapshot, 'admin')
    put.mockClear()
    now += 60_000
    expect(await cache.read(runtime, catalog)).toEqual(snapshot)
    expect(waitUntil).toHaveBeenCalledTimes(1)
    await waitUntil.mock.calls[0]?.[0]
    expect(put).toHaveBeenCalledExactlyOnceWith(
      key,
      JSON.stringify({ catalog: snapshot, fetchedAt: 300_000 }),
    )
    expect(orderBy).not.toHaveBeenCalled()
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

  it('并发刷新：较慢的后台目录在管理员写入后盖回旧值，持有新目录的实例下次读共享时补写，其他实例随后读到新目录', async () => {
    let now = 1000
    const background = createPricingCache(() => now)
    const admin = createPricingCache(() => now)
    const third = createPricingCache(() => now)
    const { runtime, get, put } = fixture()
    put.mockImplementation(async (_key: string, value: string) => {
      get.mockResolvedValue(JSON.parse(value))
    })
    // 后台刷新读完库、核对共享副本（此时还是空的）之后才写入：读-判-写之间管理员保存了新目录
    let releaseCheck!: () => void
    const checked = new Promise<void>((resolve) => {
      releaseCheck = resolve
    })
    get.mockImplementationOnce(async () => {
      await checked
      return null
    })
    const stale = background.refresh(runtime.cache, async () => snapshot, 'background')
    now += 100
    const fresh = { plans: snapshot.plans.slice(0, 1), prices: [] }
    await admin.refresh(runtime.cache, async () => fresh, 'admin')
    releaseCheck()
    await stale
    // KV 没有比较后写入：旧目录盖掉了新目录（问题复现）
    expect(JSON.parse(put.mock.calls.at(-1)?.[1] as string).catalog).toEqual(snapshot)
    // 管理员所在实例的内存到期后读共享缓存，发现共享副本更旧，补写本地的新目录
    now += 60_000
    expect(await admin.read(runtime, snapshot)).toEqual(fresh)
    const tasks = vi.mocked(runtime.background.waitUntil).mock.calls.map(([task]) => task)
    await Promise.all(tasks)
    expect(JSON.parse(put.mock.calls.at(-1)?.[1] as string).catalog).toEqual(fresh)
    expect(await third.read(runtime, snapshot)).toEqual(fresh)
  })

  it('管理员保存后 60 秒内开始的后台刷新读到公开查询缓存里的旧目录，也不会盖掉管理员目录', async () => {
    let now = 1000
    const admin = createPricingCache(() => now)
    const background = createPricingCache(() => now)
    const { runtime, get, put } = fixture()
    put.mockImplementation(async (_key: string, value: string) => {
      get.mockResolvedValue(JSON.parse(value))
    })
    const fresh = { plans: snapshot.plans.slice(0, 1), prices: [] }
    await admin.refresh(runtime.cache, async () => fresh, 'admin')
    now += 30_000
    await background.refresh(runtime.cache, async () => snapshot, 'background')
    expect(put).toHaveBeenCalledTimes(1)
    expect(await background.read(runtime, catalog)).toEqual(fresh)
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

  it('共享缓存为空时标记快照态，后台刷新补齐后按实时目录给出可买状态', async () => {
    // 模块级缓存实例与其他用例隔离：重新加载一份
    vi.resetModules()
    const { readMarketingPricing } = await import('./pricing.server.ts')
    const { runtime, waitUntil, orderBy } = fixture()
    const config = {
      PAYMENT_MODE: 'test',
      STRIPE_SECRET_KEY: 'sk_test_example',
      STRIPE_WEBHOOK_SECRET: 'whsec_example',
    } as WebRuntime['config']
    const planRow = { ...snapshot.plans[0], id: 'plan-live' }
    orderBy.mockResolvedValueOnce([planRow]).mockResolvedValueOnce([
      {
        ...snapshot.prices[0],
        id: 'price-live',
        planId: 'plan-live',
        provider: 'stripe',
        providerPriceId: 'price_live',
        currency: 'USD',
        active: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ])
    const first = await readMarketingPricing({ ...runtime, config })
    expect(first.snapshot).toBe(true)
    expect(first.prices.every((price) => !price.available)).toBe(true)
    await waitUntil.mock.calls[0]?.[0]
    const second = await readMarketingPricing({ ...runtime, config })
    expect('snapshot' in second).toBe(false)
    expect('project' in second).toBe(false)
    expect(second.prices).toMatchObject([{ id: 'price-live', available: true }])
  })
})

import type { Database } from '@saas/db'
import type { KeyValueStore } from '@saas/platform'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { examplePricingCatalog } from '../../../scripts/pricing-snapshot.ts'
import type { WebRuntime } from '../../server/runtime.ts'
import { readMarketingPricing } from './pricing.server.ts'
import {
  CATALOG_REFRESH_MS,
  compareCatalogVersions,
  createPricingCache,
  type PricingCacheEntry,
  REFRESH_RETRY_MS,
  VERSION_RESET_MS,
} from './pricing-cache.server.ts'
import type { PricingCatalog } from './pricing-data.ts'
import type { VersionedPricingCatalog } from './pricing-read.ts'

vi.mock('./pricing-snapshot.ts', async () => {
  const { examplePricingCatalog } = await import('../../../scripts/pricing-snapshot.ts')
  return { pricingSnapshot: examplePricingCatalog() }
})

const snapshot = examplePricingCatalog()
const key = 'pricing:catalog:v1'
/** 数据库快照版本 `xmin:xmax:xip`：xmax 越大越新 */
const v = (xmax: number, running: number[] = []) => `${xmax}:${xmax}:${running.join(',')}`
/** 内容不同、便于区分的目录 */
const catalogOf = (name: string): PricingCatalog => ({
  plans: [{ ...snapshot.plans[0], id: name, name }] as PricingCatalog['plans'],
  prices: [],
})
const loaded = (name: string, version: string): VersionedPricingCatalog => ({
  catalog: catalogOf(name),
  version,
})

/** 真实语义的共享缓存（单值、后写覆盖），可拦截读写 */
function sharedStore(initial?: PricingCacheEntry) {
  let value: string | null = initial ? JSON.stringify(initial) : null
  const writes: PricingCacheEntry[] = []
  const get = vi.fn(async () => (value === null ? null : JSON.parse(value)))
  const put = vi.fn(async (_key: string, next: string) => {
    value = next
    writes.push(JSON.parse(next))
  })
  const cache = { get, put, delete: vi.fn() } as unknown as KeyValueStore
  return {
    cache,
    get,
    put,
    writes,
    current: () => (value === null ? null : (JSON.parse(value) as PricingCacheEntry)),
  }
}

function runtimeOf(cache: KeyValueStore) {
  const tasks: Promise<unknown>[] = []
  const db = { name: 'business-db' } as unknown as Database
  const waitUntil = vi.fn((task: Promise<unknown>) => {
    tasks.push(task)
  })
  return { runtime: { cache, db, background: { waitUntil } }, tasks, waitUntil, db }
}

const nameOf = (catalog: PricingCatalog | undefined) => catalog?.plans[0]?.name
const names = (entry: PricingCacheEntry | null | undefined) => nameOf(entry?.catalog)

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('目录版本比较', () => {
  it('xmax 大的新；xmax 相同时进行中的事务少的新；没有版本（旧格式）最旧', () => {
    expect(compareCatalogVersions(v(11), v(10))).toBeGreaterThan(0)
    expect(compareCatalogVersions(v(10), v(11))).toBeLessThan(0)
    expect(compareCatalogVersions(v(10, [7]), v(10, [7, 8]))).toBeGreaterThan(0)
    expect(compareCatalogVersions(v(10, [7]), v(10, [7]))).toBe(0)
    expect(compareCatalogVersions(v(1), undefined)).toBeGreaterThan(0)
    expect(compareCatalogVersions(undefined, undefined)).toBe(0)
    // 64 位事务号按数值而不是字符串比较
    expect(compareCatalogVersions('9:10000000000:', '9:9999999999:')).toBeGreaterThan(0)
  })
})

describe('公开定价目录缓存', () => {
  it('新鲜目录不查库，内存命中不读共享缓存，满 60 秒再读', async () => {
    let now = 0
    const store = sharedStore({ catalog: catalogOf('A'), version: v(1), fetchedAt: 0 })
    const readCatalog = vi.fn()
    const cache = createPricingCache(() => now, readCatalog)
    const { runtime, waitUntil } = runtimeOf(store.cache)
    expect(nameOf(await cache.read(runtime, snapshot))).toBe('A')
    now = 59_999
    await cache.read(runtime, snapshot)
    expect(store.get).toHaveBeenCalledTimes(1)
    now++
    await cache.read(runtime, snapshot)
    expect(store.get).toHaveBeenCalledTimes(2)
    expect(waitUntil).not.toHaveBeenCalled()
    expect(readCatalog).not.toHaveBeenCalled()
  })

  it('满 5 分钟立即返回旧目录，并发请求只调度一次刷新；刷新读业务库（不经查询缓存）并带版本写回', async () => {
    let now = CATALOG_REFRESH_MS - 1
    const store = sharedStore({ catalog: catalogOf('A'), version: v(1), fetchedAt: 0 })
    let finish!: (value: VersionedPricingCatalog) => void
    const readCatalog = vi.fn(
      () =>
        new Promise<VersionedPricingCatalog>((resolve) => {
          finish = resolve
        }),
    )
    const cache = createPricingCache(() => now, readCatalog)
    const { runtime, tasks, db } = runtimeOf(store.cache)
    await cache.read(runtime, snapshot)
    expect(tasks).toHaveLength(0)
    now++
    const [first, second] = await Promise.all([
      cache.read(runtime, snapshot),
      cache.read(runtime, snapshot),
    ])
    expect([nameOf(first), nameOf(second)]).toEqual(['A', 'A'])
    expect(tasks).toHaveLength(1)
    expect(readCatalog).toHaveBeenCalledExactlyOnceWith(db)
    finish(loaded('B', v(2)))
    await tasks[0]
    expect(store.writes).toEqual([{ catalog: catalogOf('B'), version: v(2), fetchedAt: now }])
    expect(nameOf(await cache.read(runtime, snapshot))).toBe('B')
  })

  it('读路径从不写共享缓存：本地比共享副本新时只用本地的', async () => {
    let now = 0
    const store = sharedStore()
    const cache = createPricingCache(() => now)
    const { runtime } = runtimeOf(store.cache)
    await cache.refresh(store.cache, async () => loaded('new', v(5)))
    store.put.mockClear()
    // 另一实例把较旧的目录写回了共享缓存
    await store.cache.put(
      key,
      JSON.stringify({ catalog: catalogOf('old'), version: v(3), fetchedAt: 0 }),
    )
    store.put.mockClear()
    for (const step of [60_000, 60_000, 60_000]) {
      now += step
      const result = await cache.read(runtime, snapshot)
      expect(nameOf(result)).toBe('new')
    }
    expect(store.put).not.toHaveBeenCalled()
  })

  it('查询缓存继续返回旧结果：管理员写入新版本后，读到旧快照的刷新不写入，并改用共享的新目录', async () => {
    let now = 1000
    const store = sharedStore()
    const admin = createPricingCache(() => now)
    const background = createPricingCache(() => now)
    const { runtime } = runtimeOf(store.cache)
    await admin.refresh(store.cache, async () => loaded('admin', v(20)))
    // 71 秒后另一实例的刷新仍拿到管理员保存前的结果（如经过 max_age 60 秒 + 15 秒继续返回旧结果的查询缓存）
    now += 71_000
    await background.refresh(store.cache, async () => loaded('stale', v(12)))
    expect(store.writes.map(names)).toEqual(['admin'])
    expect(nameOf(await background.read(runtime, snapshot))).toBe('admin')
    // 管理员所在实例同样不会被旧结果带偏
    now += 60_000
    expect(nameOf(await admin.read(runtime, snapshot))).toBe('admin')
  })

  it('真正的第三写者：读-判-写交错时共享副本可能回到旧版本，持有新目录的实例不倒退，下一次到期刷新纠正共享副本', async () => {
    let now = 0
    const store = sharedStore()
    const a = createPricingCache(() => now)
    const b = createPricingCache(() => now)
    const c = createPricingCache(() => now)
    const d = createPricingCache(() => now)
    // A 读到 v1 后，核对共享副本（此时为空）与写入之间被拖住
    let releaseA!: () => void
    const held = new Promise<void>((resolve) => {
      releaseA = resolve
    })
    store.get.mockImplementationOnce(async () => {
      await held
      return null
    })
    const slow = a.refresh(store.cache, async () => loaded('v1', v(1)))
    now += 100
    await b.refresh(store.cache, async () => loaded('v3', v(3)))
    now += 100
    // C 读到 v2，核对时共享副本已是 v3：不写
    await c.refresh(store.cache, async () => loaded('v2', v(2)))
    releaseA()
    await slow
    // KV 没有比较后写入：A 在 B 之后写入了较旧的 v1（剩余窗口，文档如实记录）
    expect(store.writes.map(names)).toEqual(['v3', 'v1'])
    const { runtime } = runtimeOf(store.cache)
    now += 60_000
    // 持有较新目录的实例取本地与共享中较新的一份，不倒退
    expect(nameOf(await b.read(runtime, snapshot))).toBe('v3')
    expect(nameOf(await c.read(runtime, snapshot))).toBe('v3')
    // 只见过共享副本的新实例此时显示旧目录
    const fresh = runtimeOf(store.cache)
    const readCatalog = vi.fn(async () => loaded('v3', v(3)))
    const e = createPricingCache(() => now, readCatalog)
    expect(nameOf(await e.read(fresh.runtime, snapshot))).toBe('v1')
    expect(readCatalog).not.toHaveBeenCalled()
    // v1 条目读库满 5 分钟后，任一实例收到请求即刷新；读库与写入成功后共享副本被纠正
    now = CATALOG_REFRESH_MS
    await e.read(fresh.runtime, snapshot)
    expect(readCatalog).toHaveBeenCalledTimes(1)
    await Promise.all(fresh.tasks)
    expect(names(store.current())).toBe('v3')
    expect(nameOf(await d.read(fresh.runtime, snapshot))).toBe('v3')
  })

  it('同键写入限流（429）：本轮不重试，本实例用新目录；下次到期刷新再写', async () => {
    let now = 0
    const store = sharedStore({ catalog: catalogOf('old'), version: v(1), fetchedAt: 0 })
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    store.put.mockRejectedValueOnce(new Error('KV PUT failed: 429 Too Many Requests'))
    const readCatalog = vi.fn(async () => loaded('new', v(2)))
    const cache = createPricingCache(() => now, readCatalog)
    const { runtime, tasks } = runtimeOf(store.cache)
    now = CATALOG_REFRESH_MS
    await cache.read(runtime, snapshot)
    await Promise.all(tasks)
    expect(store.put).toHaveBeenCalledTimes(1)
    expect(names(store.current())).toBe('old')
    now += 60_000
    expect(nameOf(await cache.read(runtime, snapshot))).toBe('new')
    expect(store.put).toHaveBeenCalledTimes(1)
    now += CATALOG_REFRESH_MS
    await cache.read(runtime, snapshot)
    await Promise.all(tasks)
    expect(store.put).toHaveBeenCalledTimes(2)
    expect(names(store.current())).toBe('new')
  })

  it('滚动发布新旧实例混用同一键：旧格式条目（无版本）照常可用、被新版本刷新覆盖；旧实例后写的无版本条目不让新实例倒退', async () => {
    let now = 0
    // 旧实例写入的条目：没有 version
    const store = sharedStore({ catalog: catalogOf('legacy'), fetchedAt: 0 })
    const readCatalog = vi.fn(async () => loaded('versioned', v(7)))
    const cache = createPricingCache(() => now, readCatalog)
    const { runtime, tasks } = runtimeOf(store.cache)
    expect(nameOf(await cache.read(runtime, snapshot))).toBe('legacy')
    expect(readCatalog).not.toHaveBeenCalled()
    now = CATALOG_REFRESH_MS
    await cache.read(runtime, snapshot)
    await Promise.all(tasks)
    expect(store.current()).toEqual({
      catalog: catalogOf('versioned'),
      version: v(7),
      fetchedAt: now,
    })
    // 新条目仍带 fetchedAt：旧实例按它原来的时间规则比较
    // 旧实例随后写入较晚时间的无版本条目
    now += 1000
    await store.cache.put(
      key,
      JSON.stringify({ catalog: catalogOf('legacy-late'), fetchedAt: now }),
    )
    store.put.mockClear()
    now += 60_000
    expect(nameOf(await cache.read(runtime, snapshot))).toBe('versioned')
    expect(store.put).not.toHaveBeenCalled()
  })

  it('数据库回到更早状态（恢复、换库）：较低版本的读取晚于较高版本 10 分钟以上时以它为准', async () => {
    let now = 0
    const store = sharedStore({
      catalog: catalogOf('before-restore'),
      version: v(900),
      fetchedAt: 0,
    })
    const cache = createPricingCache(() => now)
    const { runtime } = runtimeOf(store.cache)
    now = VERSION_RESET_MS
    await cache.refresh(store.cache, async () => loaded('restored', v(50)))
    expect(store.writes).toHaveLength(0)
    now = VERSION_RESET_MS + 1
    await cache.refresh(store.cache, async () => loaded('restored', v(50)))
    expect(names(store.current())).toBe('restored')
    now += 60_000
    expect(nameOf(await cache.read(runtime, snapshot))).toBe('restored')
  })

  it('冷缓存：首实例读库失败、另一实例随后写入，首实例下一次请求就读到（不被 60 秒内存窗口挡住），且不重复读库', async () => {
    let now = 0
    const store = sharedStore()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const readCatalog = vi.fn(async (): Promise<VersionedPricingCatalog> => {
      throw new Error('connect ETIMEDOUT')
    })
    const first = createPricingCache(() => now, readCatalog)
    const { runtime, tasks } = runtimeOf(store.cache)
    expect(await first.read(runtime, snapshot)).toBe(snapshot)
    await Promise.all(tasks)
    expect(readCatalog).toHaveBeenCalledTimes(1)
    // 另一实例在第 3 秒写好目录
    now = 3000
    await createPricingCache(() => now).refresh(store.cache, async () => loaded('other', v(4)))
    // 首实例第 3.5 秒的快重读（只查共享缓存）即可读到
    now = 3500
    const quick = await first.read(runtime, snapshot, { refresh: false })
    expect(nameOf(quick)).toBe('other')
    expect(readCatalog).toHaveBeenCalledTimes(1)
  })

  it('只查共享缓存的读取不调度读库：没有目录、目录到期都不唤醒数据库', async () => {
    let now = 0
    const store = sharedStore()
    const readCatalog = vi.fn()
    const cache = createPricingCache(() => now, readCatalog)
    const { runtime, waitUntil } = runtimeOf(store.cache)
    for (let i = 0; i < 5; i++) {
      now += 1000
      expect(await cache.read(runtime, snapshot, { refresh: false })).toBe(snapshot)
    }
    expect(store.get).toHaveBeenCalledTimes(5)
    await store.cache.put(
      key,
      JSON.stringify({ catalog: catalogOf('A'), version: v(1), fetchedAt: 0 }),
    )
    now = 10 * CATALOG_REFRESH_MS
    await cache.read(runtime, snapshot, { refresh: false })
    expect(waitUntil).not.toHaveBeenCalled()
    expect(readCatalog).not.toHaveBeenCalled()
  })

  it('读库失败后按独立退避重试：60 秒内的请求不再读库，之后再试', async () => {
    let now = 0
    const store = sharedStore()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const readCatalog = vi
      .fn<(db: Database) => Promise<VersionedPricingCatalog>>()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue(loaded('A', v(1)))
    const cache = createPricingCache(() => now, readCatalog)
    const { runtime, tasks } = runtimeOf(store.cache)
    await cache.read(runtime, snapshot)
    await Promise.all(tasks)
    for (const time of [1000, 30_000, REFRESH_RETRY_MS - 1]) {
      now = time
      expect(await cache.read(runtime, snapshot)).toBe(snapshot)
    }
    expect(readCatalog).toHaveBeenCalledTimes(1)
    now = REFRESH_RETRY_MS
    await cache.read(runtime, snapshot)
    await Promise.all(tasks)
    expect(readCatalog).toHaveBeenCalledTimes(2)
    expect(nameOf(await cache.read(runtime, snapshot))).toBe('A')
  })

  it('共享读取挂起时 500 毫秒内返回快照并调度刷新；刷新时仍读不到共享副本就不盲写', async () => {
    vi.useFakeTimers()
    const store = sharedStore()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    store.get.mockReturnValue(new Promise(() => {}))
    const cache = createPricingCache(Date.now, async () => loaded('A', v(1)))
    const { runtime, tasks } = runtimeOf(store.cache)
    const result = cache.read(runtime, snapshot)
    await vi.advanceTimersByTimeAsync(500)
    expect(await result).toBe(snapshot)
    expect(tasks).toHaveLength(1)
    expect(warn.mock.calls.flat().join(' ')).toContain('pricing.cache_unavailable')
    await vi.advanceTimersByTimeAsync(500)
    await tasks[0]
    expect(store.put).not.toHaveBeenCalled()
  })

  it('共享写入挂起时记录告警并释放刷新标记，到期后可再次刷新', async () => {
    vi.useFakeTimers()
    const store = sharedStore()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    store.put.mockReturnValueOnce(new Promise(() => {}))
    let version = 1
    const cache = createPricingCache(Date.now, async () => loaded('A', v(version++)))
    const { runtime, tasks } = runtimeOf(store.cache)
    expect(await cache.read(runtime, snapshot)).toBe(snapshot)
    await vi.advanceTimersByTimeAsync(500)
    await expect(tasks[0]).resolves.toBeUndefined()
    expect(warn.mock.calls.flat().join(' ')).toContain('pricing.cache_unavailable')
    await vi.advanceTimersByTimeAsync(CATALOG_REFRESH_MS)
    await cache.read(runtime, snapshot)
    expect(tasks).toHaveLength(2)
    await tasks[1]
    expect(store.put).toHaveBeenCalledTimes(2)
  })
})

/** 只读事务里的查询替身：第一句返回快照版本，之后按套餐、价格的顺序返回行 */
function fakeDb(rows: { version?: string; plans?: unknown[]; prices?: unknown[] } | 'hang') {
  const transaction = vi.fn(async (run: (tx: unknown) => Promise<unknown>) => {
    if (rows === 'hang') return new Promise(() => {})
    const results = [rows.plans ?? [], rows.prices ?? []]
    const tx = {
      execute: async () => [{ version: rows.version ?? v(1) }],
      select: () => ({ from: () => ({ where: () => ({ orderBy: async () => results.shift() }) }) }),
    }
    return run(tx)
  })
  return { transaction } as unknown as Database
}

describe('公开定价读取（readMarketingPricing）', () => {
  it('首次无缓存且读库挂起时，页面在数据库超时前返回快照', async () => {
    vi.useFakeTimers()
    const store = sharedStore()
    const { runtime, tasks } = runtimeOf(store.cache)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const result = await readMarketingPricing({
      ...runtime,
      db: fakeDb('hang'),
      config: { PAYMENT_MODE: 'test' } as WebRuntime['config'],
    })
    expect(result.plans).toEqual(snapshot.plans)
    expect(tasks).toHaveLength(1)
    expect(warn.mock.calls.flat().join(' ')).not.toContain('pricing.database_unavailable')
    await vi.advanceTimersByTimeAsync(3000)
    await expect(tasks[0]).resolves.toBeUndefined()
    expect(warn.mock.calls.flat().join(' ')).toContain('pricing.database_unavailable')
    expect(store.put).not.toHaveBeenCalled()
  })

  it('共享缓存为空时标记快照态，后台刷新补齐后按实时目录给出可买状态', async () => {
    // 模块级缓存实例与其他用例隔离：重新加载一份
    vi.resetModules()
    const { readMarketingPricing } = await import('./pricing.server.ts')
    const store = sharedStore()
    const { runtime, tasks } = runtimeOf(store.cache)
    const config = {
      PAYMENT_MODE: 'test',
      STRIPE_SECRET_KEY: 'sk_test_example',
      STRIPE_WEBHOOK_SECRET: 'whsec_example',
    } as WebRuntime['config']
    const planRow = { ...snapshot.plans[0], id: 'plan-live' }
    const db = fakeDb({
      version: v(3),
      plans: [planRow],
      prices: [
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
      ],
    })
    const first = await readMarketingPricing({ ...runtime, db, config })
    expect(first.snapshot).toBe(true)
    expect(first.prices.every((price) => !price.available)).toBe(true)
    await tasks[0]
    expect(store.current()?.version).toBe(v(3))
    const second = await readMarketingPricing({ ...runtime, db, config })
    expect('snapshot' in second).toBe(false)
    expect('project' in second).toBe(false)
    expect(second.prices).toMatchObject([{ id: 'price-live', available: true }])
  })

  it('只查共享缓存的重读（cachedOnly）不调度读库', async () => {
    vi.resetModules()
    const { readMarketingPricing } = await import('./pricing.server.ts')
    const store = sharedStore()
    const { runtime, waitUntil } = runtimeOf(store.cache)
    const db = fakeDb({})
    const result = await readMarketingPricing(
      { ...runtime, db, config: { PAYMENT_MODE: 'test' } as WebRuntime['config'] },
      { cachedOnly: true },
    )
    expect(result.snapshot).toBe(true)
    expect(waitUntil).not.toHaveBeenCalled()
    expect(vi.mocked(db.transaction)).not.toHaveBeenCalled()
  })
})

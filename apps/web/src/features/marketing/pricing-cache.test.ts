import type { Database } from '@saas/db'
import type { KeyValueStore } from '@saas/platform'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { examplePricingCatalog } from '../../../scripts/pricing-snapshot.ts'
import type { WebRuntime } from '../../server/runtime.ts'
import { templateConfig } from '../../server/template-config.ts'
import {
  ADMIN_CONFIRM_DELAY_MS,
  CATALOG_REFRESH_MS,
  CATALOG_WAIT_MS,
  createPricingCache,
  type PricingCacheEntry,
  REFRESH_RETRY_MS,
} from './pricing-cache.server.ts'
import type { PricingCatalog } from './pricing-data.ts'
import { PROJECT_PRICING_KIND } from './pricing-kind.project.ts'
import { PRICING_READ_TIMEOUT_MS } from './pricing-read.ts'

vi.mock('./pricing-snapshot.ts', async () => {
  const { examplePricingCatalog } = await import('../../../scripts/pricing-snapshot.ts')
  return { pricingSnapshot: examplePricingCatalog() }
})

const snapshot = examplePricingCatalog()
const key = 'pricing:catalog:v1'
/** 内容不同、便于区分的目录 */
const catalogOf = (name: string): PricingCatalog => ({
  plans: [{ ...snapshot.plans[0], id: name, name }] as PricingCatalog['plans'],
  prices: [],
})

/** 真实语义的共享缓存（单值、后写覆盖），可拦截读写 */
function sharedStore(initial?: PricingCacheEntry) {
  let value: string | null = initial ? JSON.stringify(initial) : null
  const writes: PricingCacheEntry[] = []
  const get = vi.fn(async () => (value === null ? null : JSON.parse(value)))
  const put = vi.fn(async (_key: string, next: string, _options?: { retry?: boolean }) => {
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

describe('公开定价目录缓存', () => {
  it('新鲜目录不查库，内存命中不读共享缓存，满 60 秒再读', async () => {
    let now = 0
    const store = sharedStore({ catalog: catalogOf('A'), fetchedAt: 0 })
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

  it('满 1 小时立即返回旧目录，并发请求只调度一次刷新；刷新读业务库（不经查询缓存）并带读取开始时间写回', async () => {
    let now = CATALOG_REFRESH_MS - 1
    const store = sharedStore({ catalog: catalogOf('A'), fetchedAt: 0 })
    let finish!: (value: PricingCatalog) => void
    const readCatalog = vi.fn(
      () =>
        new Promise<PricingCatalog>((resolve) => {
          finish = resolve
        }),
    )
    const cache = createPricingCache(() => now, readCatalog)
    const { runtime, tasks, db } = runtimeOf(store.cache)
    await cache.read(runtime, snapshot)
    expect(tasks).toHaveLength(0)
    now++
    const started = now
    const [first, second] = await Promise.all([
      cache.read(runtime, snapshot),
      cache.read(runtime, snapshot),
    ])
    expect([nameOf(first), nameOf(second)]).toEqual(['A', 'A'])
    expect(tasks).toHaveLength(1)
    expect(readCatalog).toHaveBeenCalledExactlyOnceWith(db, expect.any(Function))
    now += 2000
    finish(catalogOf('B'))
    await tasks[0]
    expect(store.writes).toEqual([{ catalog: catalogOf('B'), fetchedAt: started }])
    expect(nameOf(await cache.read(runtime, snapshot))).toBe('B')
  })

  it('目录没变时成功核验也算刷新：写回新的读取时间，有访问时每小时才查一次库', async () => {
    let now = 0
    const store = sharedStore({ catalog: catalogOf('A'), fetchedAt: 0 })
    const readCatalog = vi.fn(async () => catalogOf('A'))
    const cache = createPricingCache(() => now, readCatalog)
    const { runtime, tasks } = runtimeOf(store.cache)
    // 3 小时里每分钟一次访问（爬虫一直在来）：只在每个整点各查一次库
    expect(CATALOG_REFRESH_MS).toBe(60 * 60_000)
    for (let minute = 1; minute <= 180; minute++) {
      now = minute * 60_000
      await cache.read(runtime, snapshot)
      await Promise.all(tasks)
    }
    expect(readCatalog).toHaveBeenCalledTimes(3)
    expect(store.writes.map((entry) => entry.fetchedAt)).toEqual([
      CATALOG_REFRESH_MS,
      2 * CATALOG_REFRESH_MS,
      3 * CATALOG_REFRESH_MS,
    ])
    // 只读共享缓存的冷实例看到刚核验过的目录，不各自立即读库
    const cold = createPricingCache(() => now, readCatalog)
    now += 60_000
    await cold.read(runtimeOf(store.cache).runtime, snapshot)
    expect(readCatalog).toHaveBeenCalledTimes(3)
  })

  it('读路径从不写共享缓存：本地比共享副本新时只用本地的', async () => {
    let now = 1000
    const store = sharedStore()
    const cache = createPricingCache(() => now)
    const { runtime } = runtimeOf(store.cache)
    await cache.refresh(store.cache, async () => catalogOf('new'))
    store.put.mockClear()
    // 另一实例把较早开始读取的目录写回了共享缓存
    await store.cache.put(key, JSON.stringify({ catalog: catalogOf('old'), fetchedAt: 0 }))
    store.put.mockClear()
    for (const step of [60_000, 60_000, 60_000]) {
      now += step
      const result = await cache.read(runtime, snapshot)
      expect(nameOf(result)).toBe('new')
    }
    expect(store.put).not.toHaveBeenCalled()
  })

  it('读库开始时间取读库函数报告的时刻（拿到连接、开启事务后）：先发起、后开始读库的一方看到新目录仍写入', async () => {
    let now = 100_000
    const store = sharedStore()
    // A 先发起，等连接（握手或排队）；B 后发起，连接现成，先读到旧目录并写入
    let connected!: () => void
    const connection = new Promise<void>((resolve) => {
      connected = resolve
    })
    const a = createPricingCache(() => now).refresh(store.cache, async (started) => {
      await connection
      started()
      return catalogOf('new')
    })
    now += 300
    await createPricingCache(() => now).refresh(store.cache, async (started) => {
      started()
      return catalogOf('old')
    })
    now += 300
    connected()
    await a
    expect(store.writes.map((entry) => [names(entry), entry.fetchedAt])).toEqual([
      ['old', 100_300],
      ['new', 100_600],
    ])
  })

  it('开始得早、写得晚的刷新：核对时共享副本已更新就不写，并改用共享的新目录', async () => {
    let now = 1000
    const store = sharedStore()
    const admin = createPricingCache(() => now)
    const background = createPricingCache(() => now)
    const { runtime } = runtimeOf(store.cache)
    // 后台刷新在第 1 秒开始读库，读得很慢
    let finish!: (value: PricingCatalog) => void
    const slow = background.refresh(
      store.cache,
      () =>
        new Promise<PricingCatalog>((resolve) => {
          finish = resolve
        }),
    )
    now += 1000
    await admin.refresh(store.cache, async () => catalogOf('admin'))
    now += 1000
    finish(catalogOf('stale'))
    await slow
    expect(store.writes.map(names)).toEqual(['admin'])
    now += 60_000
    expect(nameOf(await background.read(runtime, snapshot))).toBe('admin')
    expect(nameOf(await admin.read(runtime, snapshot))).toBe('admin')
  })

  it('真正的第三写者：读-判-写交错时共享副本可能回到旧目录，持有新目录的实例不倒退，下一次到期刷新纠正共享副本', async () => {
    let now = 0
    const store = sharedStore()
    const a = createPricingCache(() => now)
    const b = createPricingCache(() => now)
    const c = createPricingCache(() => now)
    const d = createPricingCache(() => now)
    // A 第 0 秒开始读到 v1，核对共享副本（此时为空）与写入之间被拖住
    let releaseA!: () => void
    const held = new Promise<void>((resolve) => {
      releaseA = resolve
    })
    store.get.mockImplementationOnce(async () => {
      await held
      return null
    })
    const slow = a.refresh(store.cache, async () => catalogOf('v1'))
    now += 200
    await b.refresh(store.cache, async () => catalogOf('v3'))
    // C 更早开始的读取在 B 之后才核对：共享副本已比它新，不写
    now -= 100
    await c.refresh(store.cache, async () => catalogOf('v2'))
    now += 100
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
    const readCatalog = vi.fn(async () => catalogOf('v3'))
    const e = createPricingCache(() => now, readCatalog)
    expect(nameOf(await e.read(fresh.runtime, snapshot))).toBe('v1')
    expect(readCatalog).not.toHaveBeenCalled()
    // v1 条目读库满 1 小时后，任一实例收到请求即刷新；读库与写入成功后共享副本被纠正
    now = CATALOG_REFRESH_MS
    await e.read(fresh.runtime, snapshot)
    expect(readCatalog).toHaveBeenCalledTimes(1)
    await Promise.all(fresh.tasks)
    expect(names(store.current())).toBe('v3')
    expect(nameOf(await d.read(fresh.runtime, snapshot))).toBe('v3')
  })

  it('管理员保存：立即写入，约 10 秒后确认写纠正保存前开始、保存后才写回的旧刷新', async () => {
    let now = 0
    const store = sharedStore({ catalog: catalogOf('before'), fetchedAt: 0 })
    const adminInstance = createPricingCache(() => now)
    const other = createPricingCache(() => now)
    // 另一实例的后台刷新在保存前开始读库（读到保存前的目录），核对共享副本时被拖住
    let releaseOther!: () => void
    const held = new Promise<void>((resolve) => {
      releaseOther = resolve
    })
    store.get.mockImplementationOnce(async () => {
      await held
      return null
    })
    now = 1000
    const stale = other.refresh(store.cache, async () => catalogOf('before'))
    // 第 2 秒管理员保存
    now = 2000
    let confirm!: () => void
    const confirmed = new Promise<void>((resolve) => {
      confirm = resolve
    })
    const delays: number[] = []
    const { runtime, tasks } = runtimeOf(store.cache)
    await adminInstance.refreshAfterSave(
      runtime,
      async () => catalogOf('saved'),
      (ms) => {
        delays.push(ms)
        return confirmed
      },
    )
    expect(names(store.current())).toBe('saved')
    // 旧刷新随后写回：共享副本被覆盖成保存前的目录
    releaseOther()
    await stale
    expect(names(store.current())).toBe('before')
    // 确认写在约 10 秒后重读业务库并写入
    expect(delays).toEqual([ADMIN_CONFIRM_DELAY_MS])
    now = 2000 + ADMIN_CONFIRM_DELAY_MS
    confirm()
    await Promise.all(tasks)
    expect(store.current()).toEqual({ catalog: catalogOf('saved'), fetchedAt: now })
    // 写回旧目录的实例在本地内存到期（60 秒）后改用共享的新目录
    now = 2000 + 60_000
    expect(nameOf(await other.read(runtimeOf(store.cache).runtime, snapshot))).toBe('saved')
  })

  it('切库或恢复后：新库的读取开始得更晚，直接替换旧库目录', async () => {
    let now = 0
    const store = sharedStore({ catalog: catalogOf('old-db'), fetchedAt: 0 })
    const readCatalog = vi.fn(async () => catalogOf('new-db'))
    const cache = createPricingCache(() => now, readCatalog)
    const { runtime, tasks } = runtimeOf(store.cache)
    expect(nameOf(await cache.read(runtime, snapshot))).toBe('old-db')
    // 第 2 分钟切库：管理员保存后的刷新从新库读
    now = 120_000
    await cache.refresh(store.cache, async () => catalogOf('new-db'))
    expect(names(store.current())).toBe('new-db')
    // 旧库目录不会因为任何「版本」更高而赢回来
    const reader = createPricingCache(() => now)
    now += 60_000
    expect(nameOf(await reader.read(runtimeOf(store.cache).runtime, snapshot))).toBe('new-db')
    // 没有保存时，旧库目录读库满 1 小时后的后台刷新同样把新库目录写进共享缓存
    now = CATALOG_REFRESH_MS
    const idle = sharedStore({ catalog: catalogOf('old-db'), fetchedAt: 0 })
    const background = createPricingCache(() => now, readCatalog)
    const bg = runtimeOf(idle.cache)
    await background.read(bg.runtime, snapshot)
    await Promise.all(bg.tasks)
    expect(names(idle.current())).toBe('new-db')
    expect(tasks).toHaveLength(0)
  })

  it('同键写入限流（429）：本轮不重试，本实例用新目录；下次到期刷新再写', async () => {
    let now = 0
    const store = sharedStore({ catalog: catalogOf('old'), fetchedAt: 0 })
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    store.put.mockRejectedValueOnce(new Error('KV PUT failed: 429 Too Many Requests'))
    const readCatalog = vi.fn(async () => catalogOf('new'))
    const cache = createPricingCache(() => now, readCatalog)
    const { runtime, tasks } = runtimeOf(store.cache)
    now = CATALOG_REFRESH_MS
    await cache.read(runtime, snapshot)
    await Promise.all(tasks)
    expect(store.put).toHaveBeenCalledTimes(1)
    expect(store.put.mock.calls[0]?.[2]).toEqual({ retry: false })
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

  it('滚动发布：上一版写入的带 version 字段的条目照常可用、按读取时间比较并被覆盖', async () => {
    let now = 0
    const store = sharedStore({
      catalog: catalogOf('previous'),
      fetchedAt: 0,
      version: '999:999:',
    } as PricingCacheEntry)
    const readCatalog = vi.fn(async () => catalogOf('current'))
    const cache = createPricingCache(() => now, readCatalog)
    const { runtime, tasks } = runtimeOf(store.cache)
    expect(nameOf(await cache.read(runtime, snapshot))).toBe('previous')
    expect(readCatalog).not.toHaveBeenCalled()
    now = CATALOG_REFRESH_MS
    await cache.read(runtime, snapshot)
    await Promise.all(tasks)
    expect(store.current()).toEqual({ catalog: catalogOf('current'), fetchedAt: now })
  })

  it('冷缓存：首实例读库失败、另一实例随后写入，首实例下一次请求就读到（不被 60 秒内存窗口挡住），且不重复读库', async () => {
    let now = 0
    const store = sharedStore()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const readCatalog = vi.fn(async (): Promise<PricingCatalog> => {
      throw new Error('connect ETIMEDOUT')
    })
    const first = createPricingCache(() => now, readCatalog)
    const { runtime, tasks } = runtimeOf(store.cache)
    expect(await first.read(runtime, snapshot)).toBe(snapshot)
    await Promise.all(tasks)
    expect(readCatalog).toHaveBeenCalledTimes(1)
    // 另一实例在第 3 秒写好目录
    now = 3000
    await createPricingCache(() => now).refresh(store.cache, async () => catalogOf('other'))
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
    await store.cache.put(key, JSON.stringify({ catalog: catalogOf('A'), fetchedAt: 0 }))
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
      .fn<(db: Database) => Promise<PricingCatalog>>()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue(catalogOf('A'))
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

  it('共享缓存故障但数据库正常：500 毫秒后不再等它，等读库给出目录；刷新时仍读不到共享副本就不盲写', async () => {
    vi.useFakeTimers()
    const store = sharedStore()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    store.get.mockReturnValue(new Promise(() => {}))
    const cache = createPricingCache(Date.now, async () => catalogOf('A'))
    const { runtime, tasks } = runtimeOf(store.cache)
    const result = cache.read(runtime, snapshot)
    await vi.advanceTimersByTimeAsync(600)
    expect(nameOf(await result)).toBe('A')
    expect(tasks).toHaveLength(1)
    expect(warn.mock.calls.flat().join(' ')).toContain('pricing.cache_unavailable')
    await vi.advanceTimersByTimeAsync(500)
    await tasks[0]
    expect(store.put).not.toHaveBeenCalled()
  })

  // 价格随 HTML 返回（add-front-worker design §7.2）：只有手上完全没有正式目录时才等读库
  describe('手上没有任何目录时等读库', () => {
    /** 过 `ms` 毫秒给出结果的读库 */
    const slowRead = (ms: number, result: () => PricingCatalog = () => catalogOf('A')) =>
      vi.fn(() => new Promise<PricingCatalog>((resolve) => setTimeout(() => resolve(result()), ms)))
    /** 记下读取结果是什么时候返回的 */
    const timed = (run: Promise<PricingCatalog>) => {
      const started = Date.now()
      return run.then((catalog) => ({ catalog, ms: Date.now() - started }))
    }

    it('读库给出目录就返回；并发请求共用这一次读库', async () => {
      vi.useFakeTimers()
      const store = sharedStore()
      const readCatalog = slowRead(800)
      const cache = createPricingCache(Date.now, readCatalog)
      const { runtime } = runtimeOf(store.cache)
      const early = [1, 2, 3].map(() => timed(cache.read(runtime, snapshot)))
      await vi.advanceTimersByTimeAsync(400)
      const late = timed(cache.read(runtime, snapshot))
      await vi.advanceTimersByTimeAsync(500)
      for (const { catalog, ms } of await Promise.all(early)) {
        expect(nameOf(catalog)).toBe('A')
        expect(ms).toBeLessThan(900)
      }
      expect((await late).ms).toBeLessThan(500)
      expect(readCatalog).toHaveBeenCalledTimes(1)
      expect(names(store.current())).toBe('A')
    })

    it('读库超过上限：3 秒含读共享缓存的时间，先给快照态；读库在后台完成并写共享缓存', async () => {
      vi.useFakeTimers()
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      const store = sharedStore()
      // 第一次读共享缓存挂起（占去 0.5 秒），之后恢复
      store.get.mockReturnValueOnce(new Promise(() => {}))
      const readCatalog = slowRead(4000)
      const cache = createPricingCache(Date.now, readCatalog)
      const { runtime, tasks } = runtimeOf(store.cache)
      const first = timed(cache.read(runtime, snapshot))
      await vi.advanceTimersByTimeAsync(2000)
      // 后来的请求不从头再等满一轮：读库是第 0.5 秒开始的，最多等到第 3.5 秒
      const second = timed(cache.read(runtime, snapshot))
      await vi.advanceTimersByTimeAsync(2000)
      const [a, b] = [await first, await second]
      expect([a.catalog, b.catalog]).toEqual([snapshot, snapshot])
      expect(a.ms).toBeLessThanOrEqual(CATALOG_WAIT_MS + 50)
      expect(b.ms).toBeLessThanOrEqual(1550)
      // 读库自己的截止（5 秒）还没到，照常完成并写入，下一位访客直接看到价格
      await vi.advanceTimersByTimeAsync(1000)
      await Promise.all(tasks)
      expect(readCatalog).toHaveBeenCalledTimes(1)
      expect(names(store.current())).toBe('A')
      expect(nameOf(await cache.read(runtime, snapshot))).toBe('A')
      expect(PRICING_READ_TIMEOUT_MS).toBeGreaterThan(CATALOG_WAIT_MS)
    })

    it('等待按剩余时间入睡：截止不是轮询间隔的整数倍时也正好在截止时返回', async () => {
      vi.useFakeTimers()
      const store = sharedStore()
      // 读共享缓存先用掉 10 毫秒，剩下的时间不能被 25 毫秒整除
      store.get.mockImplementationOnce(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10))
        return null
      })
      const cache = createPricingCache(Date.now, () => new Promise(() => {}))
      const waiting = timed(cache.read(runtimeOf(store.cache).runtime, snapshot))
      await vi.advanceTimersByTimeAsync(CATALOG_WAIT_MS)
      expect(await waiting).toEqual({ catalog: snapshot, ms: CATALOG_WAIT_MS })
    })

    it('数据库不可用：一失败就给快照态；之后 60 秒内直接返回，不等也不再读库', async () => {
      vi.useFakeTimers()
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      const readCatalog = vi.fn(async (): Promise<PricingCatalog> => {
        throw new Error('connect ECONNREFUSED')
      })
      const cache = createPricingCache(Date.now, readCatalog)
      const { runtime } = runtimeOf(sharedStore().cache)
      const first = timed(cache.read(runtime, snapshot))
      await vi.advanceTimersByTimeAsync(100)
      expect(await first).toMatchObject({ catalog: snapshot, ms: expect.closeTo(0, -2) })
      for (const wait of [0, 30_000, 29_000]) {
        await vi.advanceTimersByTimeAsync(wait)
        // 不推进时钟也能返回：没有在等
        const { catalog, ms } = await timed(cache.read(runtime, snapshot))
        expect([catalog, ms]).toEqual([snapshot, 0])
      }
      expect(readCatalog).toHaveBeenCalledTimes(1)
    })

    it('手上有目录时，哪怕早已过期、数据库又挂着，也不等', async () => {
      vi.useFakeTimers()
      vi.setSystemTime(100 * CATALOG_REFRESH_MS)
      const store = sharedStore({ catalog: catalogOf('old'), fetchedAt: 0 })
      const readCatalog = vi.fn(() => new Promise<PricingCatalog>(() => {}))
      const cache = createPricingCache(Date.now, readCatalog)
      const { runtime } = runtimeOf(store.cache)
      const { catalog, ms } = await timed(cache.read(runtime, snapshot))
      expect([nameOf(catalog), ms]).toEqual(['old', 0])
      expect(readCatalog).toHaveBeenCalledTimes(1)
    })
  })

  it('共享写入挂起时记录告警并释放刷新标记，到期后可再次刷新', async () => {
    vi.useFakeTimers()
    const store = sharedStore()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    store.put.mockReturnValueOnce(new Promise(() => {}))
    const cache = createPricingCache(Date.now, async () => catalogOf('A'))
    const { runtime, tasks } = runtimeOf(store.cache)
    // 目录到手就返回，不等写共享缓存
    const first = cache.read(runtime, snapshot)
    await vi.advanceTimersByTimeAsync(100)
    expect(nameOf(await first)).toBe('A')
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

/** 只读事务里的查询替身：按套餐、价格的顺序返回行 */
function fakeDb(rows: { plans?: unknown[]; prices?: unknown[] } | 'hang') {
  const transaction = vi.fn(async (run: (tx: unknown) => Promise<unknown>) => {
    if (rows === 'hang') return new Promise(() => {})
    const results = [rows.plans ?? [], rows.prices ?? []]
    const tx = {
      // 事务内的时限设置（set local）
      execute: async () => [],
      select: () => ({ from: () => ({ where: () => ({ orderBy: async () => results.shift() }) }) }),
    }
    return run(tx)
  })
  return { transaction } as unknown as Database
}

describe('公开定价读取（readMarketingPricing）', () => {
  it('首次无缓存且读库挂起时，页面最多等 3 秒就返回快照态，不下发示例套餐与金额', async () => {
    vi.useFakeTimers()
    // 模块级缓存在加载时取 Date.now：装好假时钟后重新加载一份
    vi.resetModules()
    const { readMarketingPricing } = await import('./pricing.server.ts')
    const store = sharedStore()
    const { runtime, tasks } = runtimeOf(store.cache)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const reading = readMarketingPricing({
      ...runtime,
      db: fakeDb('hang'),
      config: { PAYMENT_MODE: 'test' } as WebRuntime['config'],
    })
    await vi.advanceTimersByTimeAsync(CATALOG_WAIT_MS)
    const result = await reading
    expect(result).toMatchObject({ plans: [], prices: [], snapshot: true })
    expect(tasks).toHaveLength(1)
    expect(warn.mock.calls.flat().join(' ')).not.toContain('pricing.database_unavailable')
    await vi.advanceTimersByTimeAsync(PRICING_READ_TIMEOUT_MS - CATALOG_WAIT_MS)
    await expect(tasks[0]).resolves.toBeUndefined()
    expect(warn.mock.calls.flat().join(' ')).toContain('pricing.database_unavailable')
    expect(store.put).not.toHaveBeenCalled()
  })

  // 可买状态按项目配置的第一个支付渠道断言；没有渠道时刷新照常补齐缓存，价格始终不可买。
  // 关闭计费由公开接口的 withBilling 拦住，本函数只看渠道：关闭计费但保留渠道的项目（如全关副本）这里仍可买
  it('共享缓存为空时等读库，第一次就按实时目录给出金额与可买状态，并写进共享缓存', async () => {
    // 模块级缓存实例与其他用例隔离：重新加载一份
    vi.resetModules()
    const { readMarketingPricing } = await import('./pricing.server.ts')
    const store = sharedStore()
    const { runtime, tasks } = runtimeOf(store.cache)
    const config = {
      PAYMENT_MODE: 'test',
      STRIPE_SECRET_KEY: 'sk_test_example',
      STRIPE_WEBHOOK_SECRET: 'whsec_example',
      PAYPAL_CLIENT_ID: 'paypal-client',
      PAYPAL_CLIENT_SECRET: 'paypal-secret',
      PAYPAL_WEBHOOK_ID: 'paypal-webhook',
    } as WebRuntime['config']
    const channel = templateConfig.billing.providers[0]
    const planRow = { ...snapshot.plans[0], id: 'plan-live' }
    const db = fakeDb({
      plans: [planRow],
      prices: [
        {
          ...snapshot.prices[0],
          id: 'price-live',
          planId: 'plan-live',
          provider: channel ?? 'stripe',
          providerPriceId: 'price_live',
          currency: 'USD',
          active: true,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ],
    })
    const first = await readMarketingPricing({ ...runtime, db, config })
    expect('snapshot' in first).toBe(false)
    expect(first.prices).toMatchObject([{ id: 'price-live', available: channel !== undefined }])
    await tasks[0]
    expect(store.current()?.catalog.plans).toMatchObject([{ id: 'plan-live' }])
    const second = await readMarketingPricing({ ...runtime, db, config })
    expect('snapshot' in second).toBe(false)
    expect('project' in second).toBe(false)
    expect(second.prices).toMatchObject([{ id: 'price-live', available: channel !== undefined }])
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

describe('套餐类型常量核对', () => {
  it('刷新读到的套餐类型与项目常量不一致时记警告，一致或目录为空时不记', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const warned = async (plans: PricingCatalog['plans']) => {
      warn.mockClear()
      await createPricingCache().refresh(sharedStore().cache, async () => ({ plans, prices: [] }))
      return warn.mock.calls.flat().join(' ').includes('pricing.kind_mismatch')
    }
    // 固定两类各一个，不随项目的示例目录变化
    const planOf = (type: 'subscription' | 'credit_pack') =>
      ({ ...snapshot.plans[0], id: type, key: type, type }) as PricingCatalog['plans'][number]
    const byKind = {
      both: [planOf('subscription'), planOf('credit_pack')],
      subscriptions: [planOf('subscription')],
      packs: [planOf('credit_pack')],
    }
    expect(await warned([])).toBe(false)
    for (const [kind, plans] of Object.entries(byKind))
      expect(await warned(plans), kind).toBe(kind !== PROJECT_PRICING_KIND)
  })
})

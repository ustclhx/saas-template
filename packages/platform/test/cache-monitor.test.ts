import { describe, expect, it, vi } from 'vitest'
import {
  CACHE_ALERT_RETRY_MS,
  CACHE_ALERT_SEND_TIMEOUT_MS,
  CACHE_FAILURE_THRESHOLD,
  CACHE_FAILURE_WINDOW_MS,
  createCacheFailureMonitor,
  type KeyValueStore,
  monitorKeyValueStore,
} from '../src/index.ts'

const DAY = Date.parse('2026-12-06T08:00:00Z')
const MINUTE = 60_000

describe('缓存读写连续失败的判定', () => {
  it('同一类失败到阈值才告警；中间有一次成功就清零；投递成功后当天不再报', () => {
    let now = DAY
    const monitor = createCacheFailureMonitor({ now: () => now })
    for (let i = 1; i < CACHE_FAILURE_THRESHOLD; i++) {
      expect(monitor.record('write', false)).toBeNull()
      now += 1000
    }
    expect(monitor.record('write', true)).toBeNull()
    for (let i = 1; i < CACHE_FAILURE_THRESHOLD; i++)
      expect(monitor.record('write', false)).toBeNull()
    now += MINUTE
    const alert = monitor.record('write', false)
    expect(alert).toEqual({
      kind: 'write',
      count: CACHE_FAILURE_THRESHOLD,
      windowMinutes: 1,
      day: '2026-12-06',
    })
    monitor.settle(alert!, true)
    for (let i = 0; i < 20; i++) expect(monitor.record('write', false)).toBeNull()
  })

  it('只移除超窗的失败：第 0、2、4、6、11、12 分钟失败，第 12 分钟告警', () => {
    let now = DAY
    const monitor = createCacheFailureMonitor({ now: () => now })
    for (const minute of [0, 2, 4, 6, 11]) {
      now = DAY + minute * MINUTE
      expect(monitor.record('write', false)).toBeNull()
    }
    now = DAY + 12 * MINUTE
    expect(monitor.record('write', false)).toMatchObject({ count: 5, windowMinutes: 10 })
  })

  it('正好 10 分钟仍在窗内；全部超窗后重新计数；读与写分开计；次日可再报', () => {
    let now = DAY
    const monitor = createCacheFailureMonitor({ now: () => now })
    for (let i = 1; i < CACHE_FAILURE_THRESHOLD; i++) monitor.record('read', false)
    now += CACHE_FAILURE_WINDOW_MS
    const edge = monitor.record('read', false)
    expect(edge).toMatchObject({ kind: 'read', count: 5, windowMinutes: 10 })
    monitor.settle(edge!, true)

    const fresh = createCacheFailureMonitor({ now: () => now })
    for (let i = 1; i < CACHE_FAILURE_THRESHOLD; i++) fresh.record('read', false)
    now += CACHE_FAILURE_WINDOW_MS + 1
    expect(fresh.record('read', false)).toBeNull()
    for (let i = 1; i < CACHE_FAILURE_THRESHOLD - 1; i++) fresh.record('read', false)
    const read = fresh.record('read', false)
    expect(read).toMatchObject({ kind: 'read', count: CACHE_FAILURE_THRESHOLD })
    fresh.settle(read!, true)
    // 写入的计数没受读影响
    expect(fresh.record('write', false)).toBeNull()
    now += 24 * 3600_000
    for (let i = 1; i < CACHE_FAILURE_THRESHOLD; i++) fresh.record('read', false)
    expect(fresh.record('read', false)).toMatchObject({ kind: 'read', day: '2026-12-07' })
  })

  it('在途时不重复告警；投递失败后间隔内不重试，间隔后同类再失败可重试', () => {
    let now = DAY
    const monitor = createCacheFailureMonitor({ now: () => now })
    for (let i = 1; i < CACHE_FAILURE_THRESHOLD; i++) monitor.record('write', false)
    const first = monitor.record('write', false)
    expect(first).not.toBeNull()
    for (let i = 0; i < 10; i++) expect(monitor.record('write', false)).toBeNull()
    monitor.settle(first!, false)
    now += CACHE_ALERT_RETRY_MS - 1
    expect(monitor.record('write', false)).toBeNull()
    now += 1
    const retry = monitor.record('write', false)
    expect(retry).toMatchObject({ kind: 'write', day: '2026-12-06' })
    monitor.settle(retry!, true)
    now += CACHE_ALERT_RETRY_MS
    expect(monitor.record('write', false)).toBeNull()
  })
})

describe('迟到的投递结果', () => {
  it('旧尝试的结果不覆盖新尝试：旧的成功不记已报，也不解除新尝试的在途', () => {
    let now = DAY
    const monitor = createCacheFailureMonitor({ now: () => now })
    for (let i = 1; i < CACHE_FAILURE_THRESHOLD; i++) monitor.record('write', false)
    const first = monitor.record('write', false)!
    monitor.settle(first, false)
    now += CACHE_ALERT_RETRY_MS
    const second = monitor.record('write', false)!
    expect(second).not.toBeNull()
    monitor.settle(first, true)
    expect(monitor.record('write', false)).toBeNull()
    monitor.settle(second, false)
    now += CACHE_ALERT_RETRY_MS
    expect(monitor.record('write', false)).not.toBeNull()
  })
})

describe('固定容量', () => {
  it('10 分钟内 4 万次同类失败：每次开销不随失败数增长，只在第 5 次告警一次', () => {
    let now = DAY
    const monitor = createCacheFailureMonitor({ now: () => now })
    let alerts = 0
    const started = performance.now()
    for (let i = 0; i < 40_000; i++) {
      now = DAY + Math.floor((i * CACHE_FAILURE_WINDOW_MS) / 40_000)
      const alert = monitor.record('write', false)
      if (alert) {
        alerts++
        expect(alert.count).toBe(CACHE_FAILURE_THRESHOLD)
        monitor.settle(alert, true)
      }
    }
    expect(alerts).toBe(1)
    expect(performance.now() - started).toBeLessThan(1_000)
  })

  it('入队一直失败时，间隔后重试的告警次数仍是阈值，不是累计失败数', () => {
    let now = DAY
    const monitor = createCacheFailureMonitor({ now: () => now })
    for (let i = 1; i < CACHE_FAILURE_THRESHOLD; i++) monitor.record('read', false)
    monitor.settle(monitor.record('read', false)!, false)
    for (let i = 0; i < 20_000; i++) expect(monitor.record('read', false)).toBeNull()
    now += CACHE_ALERT_RETRY_MS
    expect(monitor.record('read', false)).toMatchObject({ count: CACHE_FAILURE_THRESHOLD })
  })

  it('连续运行 1000 天：读写每天各报一次', () => {
    let now = DAY
    const monitor = createCacheFailureMonitor({ now: () => now })
    let alerts = 0
    for (let day = 0; day < 1000; day++) {
      now = DAY + day * 24 * 3600_000
      for (const kind of ['read', 'write'] as const)
        for (let i = 0; i < CACHE_FAILURE_THRESHOLD * 2; i++) {
          const alert = monitor.record(kind, false)
          if (alert) {
            alerts++
            monitor.settle(alert, true)
          }
        }
    }
    expect(alerts).toBe(2000)
  })
})

describe('给缓存包一层计数', () => {
  const token = 'Abc123SessionTokenThatMustNotLeak'
  function failing(): KeyValueStore {
    return {
      get: (async () => {
        throw new Error(`kv down for ${token}`)
      }) as KeyValueStore['get'],
      put: async () => {
        throw new Error(`kv down for ${token}`)
      },
      delete: async () => {
        throw new Error(`kv down for ${token}`)
      },
    }
  }

  it('结果与异常原样返回；并发失败只投递一次，告警只带类型、次数和时间窗，不带键名或令牌', async () => {
    const alerts: unknown[] = []
    const kept: Promise<void>[] = []
    const kv = monitorKeyValueStore(
      failing(),
      createCacheFailureMonitor(),
      async (alert) => {
        alerts.push(alert)
      },
      (pending) => kept.push(pending),
    )
    await Promise.all(
      Array.from({ length: 20 }, () =>
        expect(kv.delete(`auth:${token}`)).rejects.toThrow('kv down'),
      ),
    )
    await Promise.all(kept)
    for (let i = 0; i < CACHE_FAILURE_THRESHOLD; i++)
      await expect(kv.put(`auth:${token}`, '{}')).rejects.toThrow('kv down')
    await Promise.all(kept)
    expect(alerts).toHaveLength(1)
    expect(kept).toHaveLength(1)
    expect(Object.keys(alerts[0] as object).sort()).toEqual([
      'count',
      'day',
      'kind',
      'windowMinutes',
    ])
    expect(JSON.stringify(alerts)).not.toContain(token)
    expect(JSON.stringify(alerts)).not.toContain('auth:')
  })

  it('入队被拒后同进程按间隔重试，成功后当天不再报；缓存调用的异常不变', async () => {
    let now = DAY
    let queueUp = false
    const send = vi.fn(async () => {
      if (!queueUp) throw new Error('queue down')
    })
    const kept: Promise<void>[] = []
    const kv = monitorKeyValueStore(
      failing(),
      createCacheFailureMonitor({ now: () => now }),
      send,
      (pending) => kept.push(pending),
    )
    for (let i = 0; i < CACHE_FAILURE_THRESHOLD; i++)
      await expect(kv.put('k', 'v')).rejects.toThrow('kv down')
    await Promise.all(kept)
    expect(send).toHaveBeenCalledOnce()
    queueUp = true
    now += CACHE_ALERT_RETRY_MS
    for (let i = 0; i < 10; i++) await expect(kv.put('k', 'v')).rejects.toThrow('kv down')
    await Promise.all(kept)
    expect(send).toHaveBeenCalledTimes(2)
    now += CACHE_ALERT_RETRY_MS
    for (let i = 0; i < 10; i++) await expect(kv.put('k', 'v')).rejects.toThrow('kv down')
    await Promise.all(kept)
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('发送到期不返回按失败处理：间隔后重试；迟到的结果不覆盖新一次尝试', async () => {
    vi.useFakeTimers({ now: DAY })
    try {
      const monitor = createCacheFailureMonitor()
      const settle = vi.spyOn(monitor, 'settle')
      const hung: { resolve: () => void }[] = []
      const timeouts: number[] = []
      const send = vi.fn(
        (_alert: unknown, timeoutMs: number) =>
          new Promise<void>((resolve) => {
            timeouts.push(timeoutMs)
            hung.push({ resolve })
          }),
      )
      const kv = monitorKeyValueStore(failing(), monitor, send)
      for (let i = 0; i < CACHE_FAILURE_THRESHOLD; i++)
        await expect(kv.put('k', 'v')).rejects.toThrow('kv down')
      expect(send).toHaveBeenCalledOnce()
      expect(timeouts).toEqual([CACHE_ALERT_SEND_TIMEOUT_MS])
      await vi.advanceTimersByTimeAsync(CACHE_ALERT_SEND_TIMEOUT_MS)
      expect(settle).toHaveBeenLastCalledWith(expect.anything(), false)
      // 间隔内不重试，间隔后再失败重试（第二次尝试也挂住）
      await expect(kv.put('k', 'v')).rejects.toThrow('kv down')
      expect(send).toHaveBeenCalledOnce()
      await vi.advanceTimersByTimeAsync(CACHE_ALERT_RETRY_MS)
      await expect(kv.put('k', 'v')).rejects.toThrow('kv down')
      expect(send).toHaveBeenCalledTimes(2)
      // 第一次迟到成功：不把当天记为已报，也不解除第二次的在途
      hung[0]?.resolve()
      await vi.advanceTimersByTimeAsync(0)
      await expect(kv.put('k', 'v')).rejects.toThrow('kv down')
      expect(send).toHaveBeenCalledTimes(2)
      // 第二次也到期失败：若迟到的第一次被当成已报，这里就不会再重试
      await vi.advanceTimersByTimeAsync(CACHE_ALERT_SEND_TIMEOUT_MS + CACHE_ALERT_RETRY_MS)
      await expect(kv.put('k', 'v')).rejects.toThrow('kv down')
      expect(send).toHaveBeenCalledTimes(3)
      // 第三次成功后当天不再报；次日可再报
      hung[2]?.resolve()
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(CACHE_ALERT_RETRY_MS)
      await expect(kv.put('k', 'v')).rejects.toThrow('kv down')
      expect(send).toHaveBeenCalledTimes(3)
      await vi.advanceTimersByTimeAsync(24 * 3600_000)
      for (let i = 0; i < CACHE_FAILURE_THRESHOLD; i++)
        await expect(kv.put('k', 'v')).rejects.toThrow('kv down')
      expect(send).toHaveBeenCalledTimes(4)
    } finally {
      vi.useRealTimers()
    }
  })

  it('读取正常时原样返回，告警投递同步抛错也不影响缓存调用', async () => {
    const store = new Map([['k', 'v']])
    const ok: KeyValueStore = {
      get: (async (key: string) => store.get(key) ?? null) as KeyValueStore['get'],
      put: async (key, value) => {
        store.set(key, value)
      },
      delete: async (key) => {
        store.delete(key)
      },
    }
    const send = vi.fn(() => {
      throw new Error('queue down')
    })
    const kv = monitorKeyValueStore(ok, createCacheFailureMonitor({ threshold: 1 }), send)
    expect(await kv.get('k')).toBe('v')
    await kv.put('x', '1')
    expect(store.get('x')).toBe('1')
    const kept: Promise<void>[] = []
    const broken = monitorKeyValueStore(
      failing(),
      createCacheFailureMonitor({ threshold: 1 }),
      send,
      (pending) => kept.push(pending),
    )
    await expect(broken.get('k')).rejects.toThrow('kv down')
    await Promise.all(kept)
    expect(send).toHaveBeenCalledOnce()
  })

  it('同键限流（429）不计入持续故障，也不清空已有失败；5xx 照常计数', async () => {
    const alerts: unknown[] = []
    const kept: Promise<void>[] = []
    const limited = Object.assign(new Error('limited'), { details: { sameKeyRateLimited: true } })
    let failWith: Error = limited
    const kv = monitorKeyValueStore(
      {
        get: (async () => null) as KeyValueStore['get'],
        put: async () => {
          throw failWith
        },
        delete: async () => {},
      },
      createCacheFailureMonitor(),
      async (alert) => {
        alerts.push(alert)
      },
      (pending) => kept.push(pending),
    )
    for (let i = 0; i < CACHE_FAILURE_THRESHOLD * 3; i++)
      await expect(kv.put('hot', 'v')).rejects.toBe(limited)
    await Promise.all(kept)
    expect(alerts).toHaveLength(0)

    failWith = new Error('KV PUT failed: 503')
    for (let i = 0; i < CACHE_FAILURE_THRESHOLD; i++) {
      await expect(kv.put('k', 'v')).rejects.toThrow('503')
      // 夹在 5xx 之间的 429 不打断连续失败的计数
      failWith = limited
      await expect(kv.put('hot', 'v')).rejects.toBe(limited)
      failWith = new Error('KV PUT failed: 503')
    }
    await Promise.all(kept)
    expect(alerts).toHaveLength(1)
  })
})

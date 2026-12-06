import { describe, expect, it, vi } from 'vitest'
import {
  CACHE_FAILURE_THRESHOLD,
  CACHE_FAILURE_WINDOW_MS,
  createCacheFailureMonitor,
  type KeyValueStore,
  monitorKeyValueStore,
} from '../src/index.ts'

const DAY = Date.parse('2026-12-06T08:00:00Z')

describe('缓存读写连续失败的判定', () => {
  it('同一类连续失败到阈值才告警一次；中间有一次成功就清零', () => {
    let now = DAY
    const monitor = createCacheFailureMonitor({ now: () => now })
    for (let i = 1; i < CACHE_FAILURE_THRESHOLD; i++) {
      expect(monitor.record('write', false)).toBeNull()
      now += 1000
    }
    expect(monitor.record('write', true)).toBeNull()
    for (let i = 1; i < CACHE_FAILURE_THRESHOLD; i++)
      expect(monitor.record('write', false)).toBeNull()
    now += 60_000
    expect(monitor.record('write', false)).toEqual({
      kind: 'write',
      count: CACHE_FAILURE_THRESHOLD,
      windowMinutes: 1,
      day: '2026-12-06',
    })
    // 同一天同一类不再报
    for (let i = 0; i < 20; i++) expect(monitor.record('write', false)).toBeNull()
  })

  it('失败间隔超过时间窗就重新计数；读与写分开计；次日可再报', () => {
    let now = DAY
    const monitor = createCacheFailureMonitor({ now: () => now })
    for (let i = 1; i < CACHE_FAILURE_THRESHOLD; i++) monitor.record('read', false)
    now += CACHE_FAILURE_WINDOW_MS + 1
    expect(monitor.record('read', false)).toBeNull()
    for (let i = 1; i < CACHE_FAILURE_THRESHOLD - 1; i++) monitor.record('read', false)
    expect(monitor.record('read', false)).toMatchObject({
      kind: 'read',
      count: CACHE_FAILURE_THRESHOLD,
    })
    // 写入的计数没受读影响
    expect(monitor.record('write', false)).toBeNull()
    now += 24 * 3600_000
    for (let i = 1; i < CACHE_FAILURE_THRESHOLD; i++) monitor.record('read', false)
    expect(monitor.record('read', false)).toMatchObject({ kind: 'read', day: '2026-12-07' })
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

  it('结果与异常原样返回，连续失败到阈值时告警只带类型、次数和时间窗，不带键名或令牌', async () => {
    const alerts: unknown[] = []
    const kv = monitorKeyValueStore(failing(), createCacheFailureMonitor(), (alert) =>
      alerts.push(alert),
    )
    for (let i = 0; i < CACHE_FAILURE_THRESHOLD; i++) {
      await expect(kv.delete(`auth:${token}`)).rejects.toThrow('kv down')
      await expect(kv.put(`auth:${token}`, '{}')).rejects.toThrow('kv down')
    }
    expect(alerts).toHaveLength(1)
    expect(Object.keys(alerts[0] as object).sort()).toEqual([
      'count',
      'day',
      'kind',
      'windowMinutes',
    ])
    expect(JSON.stringify(alerts)).not.toContain(token)
    expect(JSON.stringify(alerts)).not.toContain('auth:')
  })

  it('读取正常时原样返回，告警回调抛错也不影响缓存调用', async () => {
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
    const onAlert = vi.fn(() => {
      throw new Error('queue down')
    })
    const kv = monitorKeyValueStore(ok, createCacheFailureMonitor({ threshold: 1 }), onAlert)
    expect(await kv.get('k')).toBe('v')
    await kv.put('x', '1')
    expect(store.get('x')).toBe('1')
    const broken = monitorKeyValueStore(
      failing(),
      createCacheFailureMonitor({ threshold: 1 }),
      onAlert,
    )
    await expect(broken.get('k')).rejects.toThrow('kv down')
    expect(onAlert).toHaveBeenCalledOnce()
  })
})

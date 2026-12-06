import type { KeyValueStore } from './capabilities.ts'

// 缓存（KV / Valkey）读写连续失败告警：会话缓存等写删失败按设计只记日志、请求照常返回，
// 缓存坏了没人知道。这里在缓存外包一层计数，同一类操作连续失败到阈值就交给调用方发运营通知。
//
// 「连续」怎么算：同一类（读 / 写，写含删除）在 CACHE_FAILURE_WINDOW_MS 内连续 CACHE_FAILURE_THRESHOLD 次失败、
// 中间没有一次成功。理由：单次失败多是瞬时抖动（Cloudflare KV 偶发超时、Valkey 重连），一有成功就清零；
// 10 分钟内连着 5 次都失败基本是持续故障。计数按进程（Workers 隔离环境）各自算，低流量时可能晚一些才触发。
// 同一类每个进程每个 UTC 日最多上报一次；跨进程去重由运营通知按「类型:日期」认领（每渠道每天一条）。

export const CACHE_FAILURE_THRESHOLD = 5
export const CACHE_FAILURE_WINDOW_MS = 10 * 60_000

export type CacheOperationKind = 'read' | 'write'

export interface CacheFailureAlert {
  kind: CacheOperationKind
  /** 连续失败次数 */
  count: number
  /** 从第一次失败到触发的分钟数（向上取整） */
  windowMinutes: number
  /** 触发时的 UTC 日期 YYYY-MM-DD */
  day: string
}

export interface CacheFailureMonitor {
  record(kind: CacheOperationKind, ok: boolean): CacheFailureAlert | null
}

export function createCacheFailureMonitor(
  options: { threshold?: number; windowMs?: number; now?: () => number } = {},
): CacheFailureMonitor {
  const threshold = options.threshold ?? CACHE_FAILURE_THRESHOLD
  const windowMs = options.windowMs ?? CACHE_FAILURE_WINDOW_MS
  const now = options.now ?? Date.now
  const streaks = new Map<CacheOperationKind, { count: number; since: number }>()
  const reported = new Set<string>()
  return {
    record(kind, ok) {
      if (ok) {
        streaks.delete(kind)
        return null
      }
      const at = now()
      const current = streaks.get(kind)
      const streak =
        current && at - current.since <= windowMs
          ? { count: current.count + 1, since: current.since }
          : { count: 1, since: at }
      streaks.set(kind, streak)
      if (streak.count < threshold) return null
      const day = new Date(at).toISOString().slice(0, 10)
      if (reported.has(`${kind}:${day}`)) return null
      reported.add(`${kind}:${day}`)
      return {
        kind,
        count: streak.count,
        windowMinutes: Math.max(1, Math.ceil((at - streak.since) / 60_000)),
        day,
      }
    },
  }
}

/**
 * 给缓存包一层计数：get 记为读，put / delete 记为写；结果与异常原样返回 / 抛出。
 * 告警只带操作类型、次数和时间窗，不带键名（会话缓存的键就是令牌）。
 */
export function monitorKeyValueStore(
  kv: KeyValueStore,
  monitor: CacheFailureMonitor,
  onAlert: (alert: CacheFailureAlert) => void,
): KeyValueStore {
  async function observe<T>(kind: CacheOperationKind, run: () => Promise<T>): Promise<T> {
    let ok = false
    try {
      const result = await run()
      ok = true
      return result
    } finally {
      const alert = monitor.record(kind, ok)
      if (alert) {
        try {
          onAlert(alert)
        } catch {}
      }
    }
  }
  return {
    get: ((key: string, type?: 'json') =>
      observe('read', () => (type ? kv.get(key, type) : kv.get(key)))) as KeyValueStore['get'],
    put: (key, value, options) => observe('write', () => kv.put(key, value, options)),
    delete: (key) => observe('write', () => kv.delete(key)),
  }
}

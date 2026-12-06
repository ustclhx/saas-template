import type { KeyValueStore } from './capabilities.ts'

// 缓存（KV / Valkey）读写连续失败告警：会话缓存等写删失败按设计只记日志、请求照常返回，
// 缓存坏了没人知道。这里在缓存外包一层计数，同一类操作失败到阈值就交给调用方发运营通知。
//
// 怎么算：同一类（读 / 写，写含删除）最近 CACHE_FAILURE_WINDOW_MS 内有 CACHE_FAILURE_THRESHOLD 次失败、
// 期间没有一次成功。每类只保留窗口内的失败时间，超窗的逐笔移除，一有成功就清空。
// 理由：单次失败多是瞬时抖动（Cloudflare KV 偶发超时、Valkey 重连）；10 分钟内 5 次失败且没有成功基本是持续故障。
// 计数按进程（Workers 隔离环境）各自算，低流量时可能晚一些才触发。
//
// 上报：同一类同一时刻只有一条在途；投递成功才记为当日已报（之后当天不再报），
// 投递失败清掉在途，CACHE_ALERT_RETRY_MS 后同类再失败可重试。跨进程去重由运营通知按「类型:日期」认领。

export const CACHE_FAILURE_THRESHOLD = 5
export const CACHE_FAILURE_WINDOW_MS = 10 * 60_000
export const CACHE_ALERT_RETRY_MS = 60_000

export type CacheOperationKind = 'read' | 'write'

export interface CacheFailureAlert {
  kind: CacheOperationKind
  /** 时间窗内的失败次数 */
  count: number
  /** 从窗口内第一次失败到触发的分钟数（向上取整，至少 1） */
  windowMinutes: number
  /** 触发时的 UTC 日期 YYYY-MM-DD */
  day: string
}

export interface CacheFailureMonitor {
  /** 记一次结果；够阈值、当天未报、无在途且不在重试间隔内时返回告警，并记为在途 */
  record(kind: CacheOperationKind, ok: boolean): CacheFailureAlert | null
  /** 告警投递结果：成功记为当日已报；失败清在途，间隔后允许重试 */
  settle(alert: CacheFailureAlert, delivered: boolean): void
}

export function createCacheFailureMonitor(
  options: { threshold?: number; windowMs?: number; retryMs?: number; now?: () => number } = {},
): CacheFailureMonitor {
  const threshold = options.threshold ?? CACHE_FAILURE_THRESHOLD
  const windowMs = options.windowMs ?? CACHE_FAILURE_WINDOW_MS
  const retryMs = options.retryMs ?? CACHE_ALERT_RETRY_MS
  const now = options.now ?? Date.now
  const failures = new Map<CacheOperationKind, number[]>()
  const inFlight = new Set<CacheOperationKind>()
  const retryAt = new Map<CacheOperationKind, number>()
  const reported = new Set<string>()
  return {
    record(kind, ok) {
      if (ok) {
        failures.delete(kind)
        return null
      }
      const at = now()
      const recent = (failures.get(kind) ?? []).filter((time) => at - time <= windowMs)
      recent.push(at)
      failures.set(kind, recent)
      if (recent.length < threshold) return null
      const day = new Date(at).toISOString().slice(0, 10)
      if (reported.has(`${kind}:${day}`) || inFlight.has(kind)) return null
      if (at < (retryAt.get(kind) ?? 0)) return null
      inFlight.add(kind)
      return {
        kind,
        count: recent.length,
        windowMinutes: Math.max(1, Math.ceil((at - (recent[0] as number)) / 60_000)),
        day,
      }
    },
    settle(alert, delivered) {
      inFlight.delete(alert.kind)
      if (delivered) reported.add(`${alert.kind}:${alert.day}`)
      else retryAt.set(alert.kind, now() + retryMs)
    },
  }
}

/**
 * 缓存失败告警对应的运营通知（Web 与 Jobs 共用）：来源编号「read|write:UTC 日期」，
 * 运营通知按它每渠道每天一条；只带类型、次数和时间窗，不带键名或令牌。
 */
export function cacheFailingEvent(alert: CacheFailureAlert) {
  return {
    event: 'cache.failing' as const,
    sourceId: `${alert.kind}:${alert.day}`,
    count: alert.count,
    windowMinutes: alert.windowMinutes,
  }
}

/**
 * 给缓存包一层计数：get 记为读，put / delete 记为写；结果与异常原样返回 / 抛出。
 * 告警只带操作类型、次数和时间窗，不带键名（会话缓存的键就是令牌）。
 * send 失败（抛错或拒绝）视为未投递；keepAlive 用来让运行时等投递完成（Workers 的 waitUntil）。
 */
export function monitorKeyValueStore(
  kv: KeyValueStore,
  monitor: CacheFailureMonitor,
  send: (alert: CacheFailureAlert) => Promise<void>,
  keepAlive?: (pending: Promise<void>) => void,
): KeyValueStore {
  function report(alert: CacheFailureAlert) {
    const pending = Promise.resolve()
      .then(() => send(alert))
      .then(
        () => monitor.settle(alert, true),
        () => monitor.settle(alert, false),
      )
    try {
      keepAlive?.(pending)
    } catch {}
  }
  async function observe<T>(kind: CacheOperationKind, run: () => Promise<T>): Promise<T> {
    let ok = false
    try {
      const result = await run()
      ok = true
      return result
    } finally {
      const alert = monitor.record(kind, ok)
      if (alert) report(alert)
    }
  }
  return {
    get: ((key: string, type?: 'json') =>
      observe('read', () => (type ? kv.get(key, type) : kv.get(key)))) as KeyValueStore['get'],
    put: (key, value, options) => observe('write', () => kv.put(key, value, options)),
    delete: (key) => observe('write', () => kv.delete(key)),
  }
}

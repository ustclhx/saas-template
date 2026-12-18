import type { KeyValueStore } from './capabilities.ts'

// 缓存（KV / Valkey）读写连续失败告警：会话缓存等写删失败按设计只记日志、请求照常返回，
// 缓存坏了没人知道。这里在缓存外包一层计数，同一类操作失败到阈值就交给调用方发运营通知。
//
// 怎么算：同一类（读 / 写，写含删除）最近 CACHE_FAILURE_THRESHOLD 次失败都落在 CACHE_FAILURE_WINDOW_MS 内、
// 期间没有一次成功。每类只留最近 CACHE_FAILURE_THRESHOLD 个失败时间（固定容量，持续故障时每次失败的开销不变），
// 一有成功就清空。理由：单次失败多是瞬时抖动（Cloudflare KV 偶发超时、Valkey 重连）；10 分钟内 5 次失败且没有成功基本是持续故障。
// 能确认的同键限流（适配器标 details.sameKeyRateLimited：本实例 1 秒内另有写入同一个键时的 429）不计入；
// 来源不明的 429（可能是账户级限额）、5xx、网络错误等照常计数。限流另有 cache.kv.same_key_rate_limited 日志。
// 计数按进程（Workers 隔离环境）各自算，低流量时可能晚一些才触发。
//
// 上报：同一类同一时刻只有一次在途尝试；发送有期限（CACHE_ALERT_SEND_TIMEOUT_MS），到期按失败处理；
// 成功才记下「该类最近成功上报的 UTC 日期」（每类只留一个日期），当天不再报；失败或超时后 CACHE_ALERT_RETRY_MS 内不重试。
// 迟到的结果只认它自己那次尝试，不覆盖之后的新尝试。跨进程去重由运营通知按「类型:日期」认领。

export const CACHE_FAILURE_THRESHOLD = 5
export const CACHE_FAILURE_WINDOW_MS = 10 * 60_000
export const CACHE_ALERT_RETRY_MS = 60_000
export const CACHE_ALERT_SEND_TIMEOUT_MS = 10_000

export type CacheOperationKind = 'read' | 'write'

export interface CacheFailureAlert {
  kind: CacheOperationKind
  /** 触发判定的失败次数（即阈值：最近这么多次失败都在时间窗内） */
  count: number
  /** 这几次失败从第一次到最后一次的分钟数（向上取整，至少 1） */
  windowMinutes: number
  /** 触发时的 UTC 日期 YYYY-MM-DD */
  day: string
}

export interface CacheFailureMonitor {
  /** 记一次结果；够阈值、当天未报、无在途且不在重试间隔内时返回告警，并记为在途 */
  record(kind: CacheOperationKind, ok: boolean): CacheFailureAlert | null
  /** 告警投递结果：只认当前在途的那次尝试；成功记为当日已报，失败（含超时）进入重试间隔 */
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
  const inFlight = new Map<CacheOperationKind, CacheFailureAlert>()
  const retryAt = new Map<CacheOperationKind, number>()
  const reportedDay = new Map<CacheOperationKind, string>()
  return {
    record(kind, ok) {
      if (ok) {
        failures.delete(kind)
        return null
      }
      const at = now()
      const recent = failures.get(kind) ?? []
      recent.push(at)
      if (recent.length > threshold) recent.shift()
      failures.set(kind, recent)
      const first = recent[0] as number
      if (recent.length < threshold || at - first > windowMs) return null
      const day = new Date(at).toISOString().slice(0, 10)
      if (reportedDay.get(kind) === day || inFlight.has(kind)) return null
      if (at < (retryAt.get(kind) ?? 0)) return null
      const alert: CacheFailureAlert = {
        kind,
        count: recent.length,
        windowMinutes: Math.max(1, Math.ceil((at - first) / 60_000)),
        day,
      }
      inFlight.set(kind, alert)
      return alert
    },
    settle(alert, delivered) {
      if (inFlight.get(alert.kind) !== alert) return
      inFlight.delete(alert.kind)
      if (delivered) reportedDay.set(alert.kind, alert.day)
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

function isSameKeyRateLimited(error: unknown) {
  const details = (error as { details?: { sameKeyRateLimited?: unknown } } | null)?.details
  return details?.sameKeyRateLimited === true
}

/**
 * 给缓存包一层计数：get 记为读，put / delete 记为写；结果与异常原样返回 / 抛出。
 * 告警只带操作类型、次数和时间窗，不带键名（会话缓存的键就是令牌）。
 * send 收到期限（毫秒），应让底层操作到期结束（如 Node 队列的语句超时）；到期仍未返回也按失败处理。
 * send 失败（抛错、拒绝或超时）视为未投递；keepAlive 用来让运行时等投递完成（Workers 的 waitUntil）。
 */
export function monitorKeyValueStore(
  kv: KeyValueStore,
  monitor: CacheFailureMonitor,
  send: (alert: CacheFailureAlert, timeoutMs: number) => Promise<void>,
  keepAlive?: (pending: Promise<void>) => void,
  sendTimeoutMs = CACHE_ALERT_SEND_TIMEOUT_MS,
): KeyValueStore {
  function report(alert: CacheFailureAlert) {
    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Cache alert send timed out')), sendTimeoutMs)
    })
    const pending = Promise.race([
      Promise.resolve().then(() => send(alert, sendTimeoutMs)),
      deadline,
    ])
      .then(
        () => monitor.settle(alert, true),
        () => monitor.settle(alert, false),
      )
      .finally(() => {
        if (timer !== undefined) clearTimeout(timer)
      })
    try {
      keepAlive?.(pending)
    } catch {}
  }
  async function observe<T>(kind: CacheOperationKind, run: () => Promise<T>): Promise<T> {
    let ok = false
    let ignore = false
    try {
      const result = await run()
      ok = true
      return result
    } catch (error) {
      // 能确认的同键限流是单个热键被并发回填，不是缓存故障：不计入失败，也不清空已有的失败计数
      ignore = isSameKeyRateLimited(error)
      throw error
    } finally {
      if (!ignore) {
        const alert = monitor.record(kind, ok)
        if (alert) report(alert)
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

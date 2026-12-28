import { useCallback, useEffect, useState } from 'react'
import { timedRead } from '../app-shell/timed-read.ts'
import { PRICING_POLL_MS } from './pricing-data.ts'

/**
 * 还没有正式目录时，水合后按这些基准间隔重读，直到拿到正式目录。每次在基准上随机错峰（0.5–1.5 倍），
 * 同时打开的大量页面不会同一时刻打到服务端。
 */
export const SNAPSHOT_RETRY_MS = [1000, 2000, 4000, 8000] as const
/** 单次读取超过这个时间就中止请求、按失败处理：挂起的读取不会让加载态停在原地，也不与下一笔重叠 */
export const LIVE_PRICING_READ_TIMEOUT_MS = 10_000

/**
 * - `ready`：正式目录（共享缓存或数据库），可以展示金额与可买状态；
 * - `loading`：还没有正式目录（页面是预渲染的，或服务端只给了构建快照），正在读取；
 * - `unavailable`：重读用尽仍没有正式目录。页面保持中性（不展示快照里的示例金额），由访客手动重试（`retry`）。
 */
export type LivePricingStatus = 'ready' | 'loading' | 'unavailable'

/**
 * 定价页的目录。预渲染页（`unread: true`）还没读过目录，水合后立即 `read(false)` 一次，允许服务端调度一次后台刷新；
 * 不经过这一次，静态页的访客就没有请求会触发刷新，共享缓存一直不更新。
 * 仍没有正式目录，或服务端只能给构建快照（`snapshot: true`）时不展示金额，按 SNAPSHOT_RETRY_MS 快重读：
 * 快重读 `read(true)` 只查共享缓存、不调度读库（另一实例写好的目录随时可见，重读再多也不唤醒数据库），
 * 只在前台标签执行，隐藏时暂停、回到前台继续。已打开的页面按小时 `read(false)` 正常读取；
 * 拿到正式目录后，任何返回快照的读取都不会把它换回快照。
 * `retry()` 从头再来：立即 `read(false)` 一次，仍没有就重新快重读，时限与取消同上。
 * 每次读取带 AbortSignal：超时（LIVE_PRICING_READ_TIMEOUT_MS）或卸载时中止；同一时间最多一笔读取。
 */
export function useLivePricing<T extends { readonly snapshot?: true; readonly unread?: true }>(
  initial: T,
  read: (cachedOnly: boolean, signal: AbortSignal) => Promise<T>,
) {
  const [catalog, setCatalog] = useState(initial)
  const [status, setStatus] = useState<LivePricingStatus>(initial.snapshot ? 'loading' : 'ready')
  const [retries, setRetries] = useState(0)
  const retry = useCallback(() => setRetries((count) => count + 1), [])
  useEffect(() => {
    setCatalog(initial)
    setStatus(initial.snapshot ? 'loading' : 'ready')
    const lifetime = new AbortController()
    let trusted = !initial.snapshot
    let attempt = 0
    let reading = false
    let timeout: ReturnType<typeof setTimeout> | undefined
    const accept = (refreshed: T) => {
      if (lifetime.signal.aborted || refreshed.snapshot) return false
      trusted = true
      setCatalog(refreshed)
      setStatus('ready')
      return true
    }
    /** 同一时间最多一笔读取；上一笔未结束时跳过这次 */
    const readOnce = async (cachedOnly: boolean) => {
      if (reading) return false
      reading = true
      try {
        return accept(
          await timedRead(
            (signal) => read(cachedOnly, signal),
            LIVE_PRICING_READ_TIMEOUT_MS,
            lifetime.signal,
          ),
        )
      } catch {
        // 网络不可达、超时：快重读继续按间隔重试；小时轮询保留当前展示（结账入口始终重新读取服务端价格）
        return false
      } finally {
        reading = false
      }
    }
    const scheduleQuickRead = () => {
      clearTimeout(timeout)
      timeout = undefined
      if (trusted || document.hidden || lifetime.signal.aborted) return
      const base = SNAPSHOT_RETRY_MS[attempt]
      if (base === undefined) {
        setStatus('unavailable')
        return
      }
      timeout = setTimeout(
        async () => {
          attempt += 1
          await readOnce(true)
          timeout = undefined
          scheduleQuickRead()
        },
        base * (0.5 + Math.random()),
      )
    }
    const onVisibilityChange = () => {
      // 读取进行中（timeout 仍占着）不另排一笔，读完后自行续排
      if (document.hidden) {
        if (!reading) {
          clearTimeout(timeout)
          timeout = undefined
        }
      } else if (timeout === undefined && !reading) scheduleQuickRead()
    }
    if (initial.snapshot) {
      document.addEventListener('visibilitychange', onVisibilityChange)
      if (initial.unread || retries > 0) void readOnce(false).then(scheduleQuickRead)
      else scheduleQuickRead()
    }
    const timer = setInterval(() => void readOnce(false), PRICING_POLL_MS)
    return () => {
      lifetime.abort()
      clearTimeout(timeout)
      clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [initial, read, retries])
  return { catalog, status, retry }
}

import { Button } from '@saas/ui'
import { useEffect, useState } from 'react'
import { m } from '../../paraglide/messages.js'
import {
  getImpersonation,
  type ImpersonationViewer,
  stopAdminImpersonation,
} from '../admin/impersonation.functions.ts'
import { timedRead } from './timed-read.ts'

/** 未确认时的重试间隔：逐次加长，之后按最后一项（上限）继续，直到读到结果 */
export const IMPERSONATION_RETRY_MS = [2_000, 5_000, 15_000, 30_000, 60_000] as const
/** 单次读取超过这个时间就中止请求、按失败处理（与快速失败同一分支），不留挂住的请求 */
export const IMPERSONATION_READ_TIMEOUT_MS = 10_000
/** 浏览器没有空闲回调（Safari）或一直不空闲时，水合后最多等这么久再做首次读取 */
export const IMPERSONATION_IDLE_TIMEOUT_MS = 2_000

/** 等浏览器空闲（最多 IMPERSONATION_IDLE_TIMEOUT_MS）后执行；返回取消函数 */
function afterIdle(run: () => void): () => void {
  if (typeof window.requestIdleCallback === 'function') {
    const id = window.requestIdleCallback(run, { timeout: IMPERSONATION_IDLE_TIMEOUT_MS })
    return () => window.cancelIdleCallback(id)
  }
  const timer = setTimeout(run, IMPERSONATION_IDLE_TIMEOUT_MS)
  return () => clearTimeout(timer)
}

/**
 * 模拟登录横幅是管理员的安全提示。模拟状态属于当前会话，不进根布局加载数据和服务端 HTML
 * （公开页可能带共享缓存头，例如分享页），只在水合后经 getImpersonation（private, no-store）读取。
 * 每次整页加载水合后、浏览器空闲时都读一次，不看所在页面或本机登录标记（标记可能被清掉、存储可能不可用）；
 * 没有会话 Cookie 的请求在服务端验签前就返回，不读库。标签页在后台时等回到前台再读。
 * 读取失败或超时都算「未确认」：不显示任何提示，按 IMPERSONATION_RETRY_MS 退避重试（标签页隐藏时暂停、
 * 回到前台立即再读），只有成功确认「没在模拟」才停止。已确认在模拟时，回到前台复查；复查失败保留横幅。
 * 每次读取带 AbortSignal：超时或卸载时中止请求；同一时间最多一笔。
 */
export function ImpersonationBanner() {
  const [viewer, setViewer] = useState<ImpersonationViewer | null>(null)
  useEffect(() => {
    const lifetime = new AbortController()
    let confirmed: 'active' | 'none' | undefined
    let started = false
    let attempt = 0
    let reading = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const retryLater = () => {
      clearTimeout(timer)
      timer = undefined
      if (document.hidden) return
      const delay = IMPERSONATION_RETRY_MS[Math.min(attempt, IMPERSONATION_RETRY_MS.length - 1)]
      attempt += 1
      timer = setTimeout(() => void check(), delay)
    }
    const check = async () => {
      if (lifetime.signal.aborted || reading || confirmed === 'none') return
      started = true
      reading = true
      clearTimeout(timer)
      timer = undefined
      try {
        const value = await timedRead(
          (signal) => getImpersonation({ signal }),
          IMPERSONATION_READ_TIMEOUT_MS,
          lifetime.signal,
        )
        if (lifetime.signal.aborted) return
        attempt = 0
        confirmed = value ? 'active' : 'none'
        setViewer(value)
      } catch {
        // 已确认在模拟：保留横幅，等回到前台再复查；未确认：退避重试
        if (!lifetime.signal.aborted && confirmed !== 'active') retryLater()
      } finally {
        reading = false
      }
    }
    let cancelIdle: (() => void) | undefined
    const start = () => {
      cancelIdle = afterIdle(() => {
        cancelIdle = undefined
        // 等空闲期间标签页转入后台：回到前台再读
        if (!document.hidden) void check()
      })
    }
    const onVisibilityChange = () => {
      if (document.hidden) {
        clearTimeout(timer)
        timer = undefined
      } else if (started) void check()
      else if (!cancelIdle) start()
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    // 初次挂载时标签页在后台（后台打开的标签）：等回到前台再读
    if (!document.hidden) start()
    return () => {
      lifetime.abort()
      cancelIdle?.()
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [])
  const [ready, setReady] = useState(false)
  useEffect(() => setReady(true), [])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  if (!viewer) return null
  async function stop() {
    setBusy(true)
    try {
      await stopAdminImpersonation()
      window.location.assign('/admin/users?offset=0')
    } catch {
      setError(m.impersonation_stop_failed())
      setBusy(false)
    }
  }
  return (
    <aside
      role="status"
      aria-label={m.impersonation_label()}
      className="sticky top-0 z-50 flex flex-wrap items-center justify-center gap-3 border-b bg-amber-100 p-3 text-amber-950"
    >
      <span>
        {m.impersonation_notice({
          userEmail: viewer.userEmail,
          adminEmail: viewer.adminEmail,
        })}
      </span>
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={!ready || busy}
        className="border-amber-900/30 bg-amber-50 text-amber-950 hover:bg-amber-200"
        onClick={() => void stop()}
      >
        {m.impersonation_stop()}
      </Button>
      {error && <span role="alert">{error}</span>}
    </aside>
  )
}

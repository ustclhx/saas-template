import { Button } from '@saas/ui'
import { useEffect, useState } from 'react'
import { m } from '../../paraglide/messages.js'
import {
  getImpersonation,
  type ImpersonationViewer,
  stopAdminImpersonation,
} from '../admin/impersonation.functions.ts'
import { signedInHint } from '../i18n/home-locale.ts'

/** 未确认时的重试间隔：逐次加长，之后按最后一项（上限）继续，直到读到结果 */
export const IMPERSONATION_RETRY_MS = [2_000, 5_000, 15_000, 30_000, 60_000] as const
/** 单次读取超过这个时间按失败处理（与快速失败同一分支），不等挂住的请求 */
export const IMPERSONATION_READ_TIMEOUT_MS = 10_000

function readWithTimeout(): Promise<ImpersonationViewer | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    getImpersonation(),
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error('Impersonation read timeout')),
        IMPERSONATION_READ_TIMEOUT_MS,
      )
    }),
  ]).finally(() => clearTimeout(timer))
}

/**
 * 模拟登录横幅是管理员的安全提示。模拟状态属于当前会话，不进根布局加载数据和服务端 HTML
 * （公开页可能带共享缓存头，例如分享页），只在水合后经 getImpersonation（private, no-store）读取。
 * 应用区总是读取；公开页只在本机有登录信号（home-locale.ts，进入应用区或后台时写入）时读取，匿名访客不发请求。
 * 读取失败或超时都算「未确认」：不显示任何提示，按 IMPERSONATION_RETRY_MS 退避重试（标签页隐藏时暂停、
 * 回到前台立即再读），只有成功确认「没在模拟」才停止。已确认在模拟时，回到前台复查；复查失败保留横幅。
 */
export function ImpersonationBanner({ appArea }: { appArea: boolean }) {
  const [viewer, setViewer] = useState<ImpersonationViewer | null>(null)
  const [enabled, setEnabled] = useState(false)
  // 登录信号只在浏览器里有：水合后判断，服务端与首次渲染一致
  useEffect(() => {
    if (appArea || signedInHint()) setEnabled(true)
  }, [appArea])
  useEffect(() => {
    if (!enabled) return
    let active = true
    let confirmed: 'active' | 'none' | undefined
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
      if (!active || reading || confirmed === 'none') return
      reading = true
      clearTimeout(timer)
      timer = undefined
      try {
        const value = await readWithTimeout()
        if (!active) return
        attempt = 0
        confirmed = value ? 'active' : 'none'
        setViewer(value)
      } catch {
        // 已确认在模拟：保留横幅，等回到前台再复查；未确认：退避重试
        if (active && confirmed !== 'active') retryLater()
      } finally {
        reading = false
      }
    }
    const onVisibilityChange = () => {
      if (document.hidden) {
        clearTimeout(timer)
        timer = undefined
      } else void check()
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    void check()
    return () => {
      active = false
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [enabled])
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

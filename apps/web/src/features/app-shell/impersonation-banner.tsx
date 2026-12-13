import { Button } from '@saas/ui'
import { useEffect, useState } from 'react'
import { m } from '../../paraglide/messages.js'
import {
  getImpersonation,
  type ImpersonationViewer,
  stopAdminImpersonation,
} from '../admin/impersonation.functions.ts'

/**
 * 模拟登录横幅是管理员的安全提示。根布局在冷库截止时间内没读到时传 'unknown'，
 * 水合后用同一个 server function 补查一次，读到才显示；补查失败按无模拟登录处理。
 */
export function ImpersonationBanner({
  viewer: initial,
}: {
  viewer: ImpersonationViewer | null | 'unknown'
}) {
  const [viewer, setViewer] = useState(initial === 'unknown' ? null : initial)
  useEffect(() => {
    if (initial !== 'unknown') {
      setViewer(initial)
      return
    }
    let active = true
    getImpersonation()
      .then((value) => {
        if (active) setViewer(value)
      })
      .catch(() => {
        // 服务端已记录读取失败；不显示横幅，下次进入页面再读
      })
    return () => {
      active = false
    }
  }, [initial])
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

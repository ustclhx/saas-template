import { Button } from '@saas/ui'
import { useEffect, useState } from 'react'
import { m } from '../../paraglide/messages.js'
import { stopAdminImpersonation } from '../admin/impersonation.functions.ts'

export function ImpersonationBanner({
  viewer,
}: {
  viewer: { userEmail: string; adminEmail: string } | null
}) {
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

import { Button } from '@saas/ui'
import { useEffect, useId, useState } from 'react'
import { m } from '../../paraglide/messages.js'
import type { Locale } from '../../paraglide/runtime.js'
import { signOut as signOutClient } from '../auth/auth-client.ts'
import { loginHref, loginReturnHref } from '../auth/login-href.ts'
import { redirectToLogin, sessionEndMessage } from '../auth/session-end.ts'
import { useMountedRef } from '../auth/use-mounted.ts'
import { forgetSignedIn } from '../i18n/home-locale.ts'
import { usePageLocale } from '../i18n/page-locale.ts'
import { knownErrorMessage } from '../settings/copy.ts'
import { removeAccount, removeWorkspace } from './deletion.functions.ts'

/** 服务端错误码对应的界面文字；未收录的显示服务端原文 */
const errorMessages: Record<string, (inputs: object, options: { locale: Locale }) => string> = {
  REAUTHENTICATION_REQUIRED: m.account_deletion_error_reauth,
  SOLE_WORKSPACE_OWNER: m.account_deletion_error_sole_owner,
  WORKSPACE_NOT_FOUND: m.account_deletion_error_not_found,
  WORKSPACE_PERMISSION: m.account_deletion_error_permission,
}

export function DeletionSection({
  accountUserId,
  workspace,
  supportEmail,
  refundReminder,
}: {
  /** 页面加载时的用户：另一标签页换了账号时服务端拒绝删除（@saas/auth/account-user） */
  accountUserId: string
  workspace?: { id: string; name: string }
  supportEmail: string
  refundReminder?: { eligibleCount: number; pendingCount: number; billingHref: string }
}) {
  const headingId = useId()
  const [hydrated, setHydrated] = useState(false)
  useEffect(() => setHydrated(true), [])
  const [confirmation, setConfirmation] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const pageLocale = usePageLocale()
  const mounted = useMountedRef()
  const [completed, setCompleted] = useState(false)
  const [blocked, setBlocked] = useState<{ id: string; name: string; slug: string }[]>([])
  const label = workspace ? workspace.name : 'DELETE'
  async function submit() {
    setBusy(true)
    setError('')
    try {
      const result = workspace
        ? await removeWorkspace({ data: { accountUserId, workspaceId: workspace.id } })
        : await removeAccount({ data: { accountUserId } })
      // 账号已删除：即使组件已卸载也要清除客户端登录信号与首页语言标记，避免回到首页仍按已登录旧语言跳转
      if (result.ok && !workspace) forgetSignedIn()
      if (!mounted.current) return
      if (result.ok) {
        window.location.assign(workspace ? '/app' : loginHref(pageLocale))
        return
      }
      if (result.code === 'SESSION_REQUIRED') {
        setError(redirectToLogin(pageLocale))
        return
      }
      setCompleted(result.deletionCompleted)
      setError(
        knownErrorMessage(result.code, pageLocale) ??
          (result.deletionCompleted
            ? m.account_deletion_completed({}, { locale: pageLocale })
            : (errorMessages[result.code]?.({}, { locale: pageLocale }) ?? result.message)),
      )
      setBlocked(result.workspaces)
    } catch (error) {
      if (!mounted.current) return
      setError(
        sessionEndMessage(error, pageLocale) ??
          m.account_deletion_failed({}, { locale: pageLocale }),
      )
    } finally {
      if (mounted.current) setBusy(false)
    }
  }
  async function signInAgain() {
    setBusy(true)
    try {
      const result = await signOutClient()
      if (!mounted.current) return
      if (result.error) throw new Error(result.error.message)
      window.location.assign(loginReturnHref(pageLocale, '/account'))
    } catch {
      if (!mounted.current) return
      setError(m.account_deletion_sign_out_failed({}, { locale: pageLocale }))
      setBusy(false)
    }
  }
  return (
    <section
      aria-labelledby={headingId}
      className="grid gap-3 rounded-lg border border-destructive p-6"
    >
      <h2 id={headingId} className="font-semibold text-title">
        {workspace ? m.account_deletion_heading_workspace() : m.account_deletion_heading_account()}
      </h2>
      <p>
        {workspace
          ? m.account_deletion_intro_workspace({ name: workspace.name })
          : m.account_deletion_intro_account()}
      </p>
      <p>
        {m.account_deletion_refund_policy()} {m.account_deletion_support_prompt()}{' '}
        <a className="underline" href={`mailto:${supportEmail}`}>
          {m.account_deletion_support_link()}
        </a>
      </p>
      {refundReminder && (
        <p>
          {m.account_deletion_refund_summary({
            eligible: refundReminder.eligibleCount,
            pending: refundReminder.pendingCount,
          })}{' '}
          <a className="underline" href={refundReminder.billingHref}>
            {m.account_deletion_refund_link()}
          </a>
        </p>
      )}
      {!workspace && (
        <button
          type="button"
          className="underline text-left"
          disabled={!hydrated || busy || completed}
          onClick={signInAgain}
        >
          {m.account_deletion_reauth()}
        </button>
      )}
      <label className="grid gap-2">
        {m.account_deletion_confirm_label({ label })}
        <input
          className="rounded border p-2"
          value={confirmation}
          onChange={(event) => setConfirmation(event.target.value)}
          autoComplete="off"
          disabled={!hydrated || busy || completed}
        />
      </label>
      {error && <p role="alert">{error}</p>}
      {completed && (
        <a className="underline" href={workspace ? '/app' : loginHref(pageLocale)}>
          {m.account_deletion_continue()}
        </a>
      )}
      {blocked.length > 0 && (
        <ul>
          {blocked.map((item) => (
            <li key={item.id}>
              <a className="underline" href={`/app/${item.slug}`}>
                {item.name}
              </a>
              {m.account_deletion_blocked_suffix()}
            </li>
          ))}
        </ul>
      )}
      <Button
        type="button"
        variant="destructive"
        disabled={!hydrated || busy || completed || confirmation !== label}
        onClick={() => void submit()}
      >
        {busy
          ? m.account_deletion_deleting()
          : workspace
            ? m.account_deletion_submit_workspace()
            : m.account_deletion_submit_account()}
      </Button>
    </section>
  )
}

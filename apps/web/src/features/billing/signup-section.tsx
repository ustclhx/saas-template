import { Button } from '@saas/ui'
import { useEffect, useState } from 'react'
import { m } from '../../paraglide/messages.js'
import { accountAuthClient } from '../auth/auth-client.ts'
import { sessionEndMessage } from '../auth/session-end.ts'
import { useMountedRef } from '../auth/use-mounted.ts'
import { usePageLocale } from '../i18n/page-locale.ts'
import { knownErrorMessage } from '../settings/copy.ts'
import { claimSignupBonus } from './signup.functions.ts'

export function SignupBonusSection({
  userId,
  verified,
  email,
  credits,
  received,
}: {
  /** 页面加载时的用户：另一标签页换了账号时服务端拒绝（@saas/auth/account-user） */
  userId: string
  email: string
  verified: boolean
  credits: number
  /** 已到账的注册积分；没有领过为 null */
  received: number | null
}) {
  const [ready, setReady] = useState(false)
  useEffect(() => setReady(true), [])
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [granted, setGranted] = useState<number | null>(null)
  const pageLocale = usePageLocale()
  const mounted = useMountedRef()
  const total = granted ?? received
  // 停发后，领过的人仍能看到到账记录
  if (total === null && credits <= 0) return null
  async function claim() {
    setBusy(true)
    setMessage('')
    const text = { locale: pageLocale }
    try {
      if (!verified) {
        const result = await accountAuthClient(userId).sendVerificationEmail({
          email,
          callbackURL: '/account',
        })
        if (!mounted.current) return
        if (result.error)
          return setMessage(
            knownErrorMessage(result.error.code, pageLocale) ??
              m.auth_could_not_send_verification_email_please_try_again({}, text),
          )
        setMessage(m.account_verification_sent({}, text))
      } else {
        const result = await claimSignupBonus({ data: { accountUserId: userId } })
        if (!mounted.current) return
        if (result.status === 'granted') return setGranted(result.credits)
        setMessage(
          result.status === 'account_switched'
            ? (knownErrorMessage(result.code, pageLocale) ?? '')
            : result.status === 'already_claimed'
              ? m.billing_signup_already_claimed({}, text)
              : result.status === 'blacklisted'
                ? m.billing_signup_domain_ineligible({}, text)
                : result.status === 'unverified'
                  ? m.billing_signup_verify_first({}, text)
                  : result.status === 'network_limited'
                    ? m.billing_signup_network_limited({}, text)
                    : m.billing_signup_unavailable({}, text),
        )
      }
    } catch (error) {
      if (!mounted.current) return
      setMessage(
        sessionEndMessage(error, pageLocale) ??
          (verified
            ? m.billing_signup_claim_failed({}, text)
            : m.auth_could_not_send_verification_email_please_try_again({}, text)),
      )
    } finally {
      if (mounted.current) setBusy(false)
    }
  }
  return (
    <section data-testid="signup-credits" className="rounded-xl border p-6">
      <h2 className="font-semibold">{m.billing_signup_title()}</h2>
      {total === null ? (
        <>
          <p>
            {verified
              ? m.billing_signup_verified_desc()
              : m.billing_signup_unverified_desc({ credits })}
          </p>
          <Button type="button" disabled={!ready || busy} onClick={() => void claim()}>
            {verified
              ? busy
                ? m.billing_signup_claiming()
                : m.billing_signup_claim()
              : busy
                ? m.auth_sending()
                : m.account_verification_send()}
          </Button>
          {message && <p role="status">{message}</p>}
        </>
      ) : (
        <p role="status">{m.billing_signup_received({ credits: total })}</p>
      )}
    </section>
  )
}

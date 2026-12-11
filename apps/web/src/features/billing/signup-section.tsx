import { Button } from '@saas/ui'
import { useEffect, useState } from 'react'
import { accountAuthClient } from '../auth/auth-client.ts'
import { sessionEndMessage } from '../auth/session-end.ts'
import { useMountedRef } from '../auth/use-mounted.ts'
import { usePageLocale } from '../i18n/page-locale.ts'
import { knownErrorMessage } from '../settings/copy.ts'
import { claimSignupBonus } from './signup.functions.ts'

const CLAIM_FAILED = 'Unable to claim signup credits. Please try again.'

export function SignupBonusSection({
  userId,
  verified,
  email,
  credits,
}: {
  /** 页面加载时的用户：另一标签页换了账号时服务端拒绝（@saas/auth/account-user） */
  userId: string
  email: string
  verified: boolean
  credits: number
}) {
  const [ready, setReady] = useState(false)
  useEffect(() => setReady(true), [])
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const pageLocale = usePageLocale()
  const mounted = useMountedRef()
  if (credits <= 0) return null
  async function claim() {
    setBusy(true)
    setMessage('')
    try {
      if (!verified) {
        const result = await accountAuthClient(userId).sendVerificationEmail({
          email,
          callbackURL: '/account',
        })
        if (!mounted.current) return
        if (result.error)
          return setMessage(knownErrorMessage(result.error.code, pageLocale) ?? CLAIM_FAILED)
        setMessage('Verification email sent. Your credits will be added after verification.')
      } else {
        const result = await claimSignupBonus({ data: { accountUserId: userId } })
        if (!mounted.current) return
        setMessage(
          result.status === 'account_switched'
            ? (knownErrorMessage(result.code, pageLocale) ?? '')
            : result.status === 'granted'
              ? `Added ${result.credits} credits to your personal account.`
              : result.status === 'already_claimed'
                ? 'This email has already received its signup credits.'
                : result.status === 'blacklisted'
                  ? 'This email domain is not eligible for signup credits.'
                  : result.status === 'unverified'
                    ? 'Verify your email to receive signup credits.'
                    : 'Signup credits are unavailable.',
        )
      }
    } catch (error) {
      if (!mounted.current) return
      setMessage(sessionEndMessage(error, pageLocale) ?? CLAIM_FAILED)
    } finally {
      if (mounted.current) setBusy(false)
    }
  }
  return (
    <section data-testid="signup-credits" className="rounded-xl border p-6">
      <h2 className="font-semibold">Signup credits</h2>
      <p>
        {verified
          ? 'Claim your signup credits, or retry if verification completed without adding them.'
          : `Verify your email to receive ${credits} credits in your personal account.`}
      </p>
      <Button type="button" disabled={!ready || busy} onClick={() => void claim()}>
        {busy
          ? 'Please wait…'
          : verified
            ? 'Claim signup credits'
            : `Verify email to claim ${credits} credits`}
      </Button>
      {message && <p role="status">{message}</p>}
    </section>
  )
}

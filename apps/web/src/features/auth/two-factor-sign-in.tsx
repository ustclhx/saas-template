import { Button, useAppForm } from '@saas/ui'
import { useState } from 'react'
import { z } from 'zod'
import { m } from '../../paraglide/messages.js'
import { authClient } from './auth-client.ts'
import { FormAlert, StatusAlert } from './auth-layout.tsx'
import { AUTH_ERROR_MESSAGES, authErrorMessage, isSecondStepOver } from './errors.ts'
import { finishSignIn } from './sign-in-outcome.ts'
import { useTurnstile } from './turnstile.tsx'
import { useAuthRequest } from './use-auth-request.ts'

/**
 * 登录第二步：验证器的 6 位验证码，或备用码。此时还没有会话，凭密码步骤留下的第二步 Cookie
 * （10 分钟有效）提交；通过后与普通登录走同一个 `finishSignIn`。
 * `onBack`：回到密码步骤；第二步已经作废时带上要显示的原因。
 */
export function TwoFactorSignIn({
  siteKey,
  onBack,
}: {
  siteKey: string | null
  onBack: (error: string | null) => void
}) {
  const turnstile = useTurnstile(siteKey, 'two-factor')
  const { error, setError, run } = useAuthRequest(turnstile)
  const [backup, setBackup] = useState(false)
  const form = useAppForm({
    defaultValues: { code: '' },
    validators: {
      onSubmit: z.object({
        code: backup
          ? z.string().trim().min(1, m.auth_two_factor_enter_backup_code())
          : // 验证器常把验证码显示为「123 456」，粘贴带空格也接受
            z.string().regex(/^\s*(?:\d\s*){6}$/, m.auth_enter_the_6_digit_code()),
      }),
    },
    onSubmit: async ({ value }) => {
      const code = value.code.replace(/\s/g, '')
      const data = await run(
        (headers) =>
          backup
            ? authClient().twoFactor.verifyBackupCode({ code, fetchOptions: { headers } })
            : authClient().twoFactor.verifyTotp({ code, fetchOptions: { headers } }),
        (failure) => {
          if (isSecondStepOver(failure)) onBack(authErrorMessage(failure))
        },
      )
      if (data) finishSignIn(data, () => setError(AUTH_ERROR_MESSAGES.UNKNOWN))
    },
  })
  return (
    <form.AppForm>
      <form.Form aria-label={m.auth_two_factor_title()}>
        <StatusAlert>
          {backup ? m.auth_two_factor_backup_hint() : m.auth_two_factor_hint()}
        </StatusAlert>
        <FormAlert message={error} />
        <form.AppField name="code">
          {(field) =>
            backup ? (
              <field.TextField
                key="backup"
                label={m.auth_two_factor_backup_code()}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
              />
            ) : (
              <field.TextField
                key="totp"
                label={m.auth_two_factor_code()}
                inputMode="numeric"
                autoComplete="one-time-code"
              />
            )
          }
        </form.AppField>
        {turnstile.widget}
        <form.SubmitButton pendingLabel={m.auth_signing_in()} disabled={!turnstile.ready}>
          {m.auth_sign_in()}
        </form.SubmitButton>
        <Button
          type="button"
          variant="link"
          onClick={() => {
            setBackup(!backup)
            setError(null)
            form.reset()
          }}
        >
          {backup ? m.auth_two_factor_use_authenticator() : m.auth_two_factor_use_backup_code()}
        </Button>
        <Button type="button" variant="link" onClick={() => onBack(null)}>
          {m.auth_two_factor_back()}
        </Button>
      </form.Form>
    </form.AppForm>
  )
}

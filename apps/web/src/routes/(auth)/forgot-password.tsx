import { useAppForm } from '@saas/ui'
import { createFileRoute, Link } from '@tanstack/react-router'
import { useState } from 'react'
import { z } from 'zod'
import { authClient } from '../../features/auth/auth-client.ts'
import {
  AuthLayout,
  authLinkClassName,
  FormAlert,
  StatusAlert,
} from '../../features/auth/auth-layout.tsx'
import { loadAuthUiOptions } from '../../features/auth/options.functions.ts'
import { mailReturnURL } from '../../features/auth/session-end.ts'
import { useTurnstile } from '../../features/auth/turnstile.tsx'
import { useAuthRequest } from '../../features/auth/use-auth-request.ts'
import { useInvitationSearch } from '../../features/auth/visitor-hints.ts'
import { compactSearch, optionalString } from '../../features/routing/search.ts'
import { withBrand } from '../../features/seo/page-title.ts'
import { m } from '../../paraglide/messages.js'
import { templateConfig } from '../../server/template-config.ts'

/** 按当前请求或页面语言读取文案，避免在模块初始化时固定语言。 */
const COPY = {
  get metaTitle() {
    return m.auth_forgot_password()
  },
  get title() {
    return m.auth_reset_your_password()
  },
  get description() {
    return m.auth_enter_your_email_and_we_ll_send_you()
  },
  get email() {
    return m.auth_email()
  },
  get submit() {
    return m.auth_send_reset_link()
  },
  get pending() {
    return m.auth_sending()
  },
  // 不论邮箱是否注册都给出同样的提示，不泄露账号是否存在
  sent: (email: string) => m.auth_if_an_account_exists_for_you_will_receive({ email: email }),
  get backToLogin() {
    return m.auth_back_to_sign_in()
  },
  get unavailable() {
    return m.auth_password_sign_in_is_not_enabled()
  },
  get invalidEmail() {
    return m.auth_enter_a_valid_email_address()
  },
} as const

const schema = () => z.object({ email: z.email(COPY.invalidEmail) })

export const Route = createFileRoute('/(auth)/forgot-password')({
  // 从邀请来的人由登录页带到这里，重置后回到同一份邀请
  validateSearch: (search: Record<string, unknown>) =>
    compactSearch({ redirect: optionalString(search.redirect) }),
  loader: loadAuthUiOptions,
  head: () => ({ meta: [{ title: withBrand(COPY.metaTitle, templateConfig.app.name) }] }),
  component: ForgotPasswordPage,
})

function ForgotPasswordPage() {
  const options = Route.useLoaderData()
  const invitation = useInvitationSearch(options, Route.useSearch().redirect)
  return (
    <AuthLayout
      title={COPY.title}
      description={COPY.description}
      footer={
        <Link to="/login" search={invitation} className={authLinkClassName}>
          {COPY.backToLogin}
        </Link>
      }
    >
      {options.emailPassword ? (
        <ForgotPasswordForm siteKey={options.turnstileSiteKey} />
      ) : (
        <FormAlert message={COPY.unavailable} />
      )}
    </AuthLayout>
  )
}

function ForgotPasswordForm({ siteKey }: { siteKey: string | null }) {
  const turnstile = useTurnstile(siteKey, 'reset-password')
  const { error, run } = useAuthRequest(turnstile)
  const [sentTo, setSentTo] = useState<string | null>(null)
  const form = useAppForm({
    defaultValues: { email: '' },
    validators: { onSubmit: schema() },
    onSubmit: async ({ value }) => {
      const data = await run((headers) =>
        authClient().requestPasswordReset({
          email: value.email,
          // 邮件链接经 /api/auth/reset-password/:token 校验后回到该页，带 ?token= 或 ?error=，与本页同一种语言、同一份邀请
          redirectTo: mailReturnURL('/reset-password'),
          fetchOptions: { headers },
        }),
      )
      if (data) setSentTo(value.email)
    },
  })

  if (sentTo !== null) return <StatusAlert>{COPY.sent(sentTo)}</StatusAlert>
  return (
    <form.AppForm>
      <form.Form aria-label={COPY.title}>
        <FormAlert message={error} />
        <form.AppField name="email">
          {(field) => <field.TextField label={COPY.email} type="email" autoComplete="email" />}
        </form.AppField>
        {turnstile.widget}
        <form.SubmitButton pendingLabel={COPY.pending} disabled={!turnstile.ready}>
          {COPY.submit}
        </form.SubmitButton>
      </form.Form>
    </form.AppForm>
  )
}

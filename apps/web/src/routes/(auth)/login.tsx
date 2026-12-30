import { Badge, Button, useAppForm } from '@saas/ui'
import { createFileRoute, Link } from '@tanstack/react-router'
import { type ReactNode, useEffect, useState } from 'react'
import { z } from 'zod'
import { authClient } from '../../features/auth/auth-client.ts'
import {
  AuthDivider,
  AuthLayout,
  authLinkClassName,
  FormAlert,
  StatusAlert,
} from '../../features/auth/auth-layout.tsx'
import { AUTH_EMAIL_EXPIRY } from '../../features/auth/email-expiry.ts'
import { AUTH_ERROR_MESSAGES, authErrorMessage } from '../../features/auth/errors.ts'
import { loginHref } from '../../features/auth/login-href.ts'
import { loadAuthUiOptions } from '../../features/auth/options.functions.ts'
import type { AuthUiOptions, LastLoginMethod } from '../../features/auth/options.ts'
import { signInErrorURL } from '../../features/auth/session-end.ts'
import { signInCallbackURL } from '../../features/auth/sign-in-destination.ts'
import { finishSignIn } from '../../features/auth/sign-in-outcome.ts'
import { useTurnstile } from '../../features/auth/turnstile.tsx'
import { TwoFactorSignIn } from '../../features/auth/two-factor-sign-in.tsx'
import { useAuthRequest } from '../../features/auth/use-auth-request.ts'
import { useInvitationSearch, useVisitorHints } from '../../features/auth/visitor-hints.ts'
import { compactSearch, optionalString } from '../../features/routing/search.ts'
import { withBrand } from '../../features/seo/page-title.ts'
import { m } from '../../paraglide/messages.js'
import { getLocale } from '../../paraglide/runtime.js'
import { templateConfig } from '../../server/template-config.ts'

/** 按当前请求或页面语言读取文案，避免在模块初始化时固定语言。 */
const COPY = {
  get metaTitle() {
    return m.auth_sign_in()
  },
  get title() {
    return m.auth_sign_in()
  },
  get email() {
    return m.auth_email()
  },
  get password() {
    return m.auth_password()
  },
  get code() {
    return m.auth_verification_code()
  },
  get forgotPassword() {
    return m.auth_forgot_password_link()
  },
  get signIn() {
    return m.auth_sign_in()
  },
  get signingIn() {
    return m.auth_signing_in()
  },
  get sendCode() {
    return m.auth_send_code()
  },
  get sendingCode() {
    return m.auth_sending()
  },
  codeSent: (email: string) =>
    m.auth_we_sent_a_6_digit_code_to_it({ email, minutes: AUTH_EMAIL_EXPIRY.otpMinutes }),
  get useAnotherEmail() {
    return m.auth_use_a_different_email()
  },
  get resendCode() {
    return m.auth_resend_code()
  },
  resendCodeIn: (seconds: number) => m.auth_resend_code_in({ seconds }),
  get sendLink() {
    return m.auth_send_magic_link()
  },
  get sendingLink() {
    return m.auth_sending()
  },
  linkSent: (email: string) => m.auth_check_for_a_sign_in_link({ email: email }),
  get or() {
    return m.auth_or()
  },
  get lastUsed() {
    return m.auth_last_used()
  },
  modes: {
    get password() {
      return m.auth_sign_in_with_password()
    },
    get otp() {
      return m.auth_sign_in_with_email_code()
    },
    get magicLink() {
      return m.auth_sign_in_with_magic_link()
    },
  },
  oauth: {
    get google() {
      return m.auth_continue_with_google()
    },
    get github() {
      return m.auth_continue_with_github()
    },
  },
  get noAccount() {
    return m.auth_don_t_have_an_account()
  },
  get register() {
    return m.auth_sign_up()
  },
  get noMethods() {
    return m.auth_sign_in_is_not_available_right_now()
  },
  get invalidEmail() {
    return m.auth_enter_a_valid_email_address()
  },
  get passwordRequired() {
    return m.auth_enter_your_password()
  },
  get invalidCode() {
    return m.auth_enter_the_6_digit_code()
  },
} as const

type Mode = keyof typeof COPY.modes

const LAST_METHOD_MODE: Partial<Record<LastLoginMethod, Mode>> = {
  email: 'password',
  'email-otp': 'otp',
  'magic-link': 'magicLink',
}

function LastUsedBadge() {
  return (
    <Badge color="accent" size="compact">
      {COPY.lastUsed}
    </Badge>
  )
}

export const Route = createFileRoute('/(auth)/login')({
  // OAuth / 魔法链接失败时 Better Auth 把错误码放在 ?error= 中带回登录页
  validateSearch: (search: Record<string, unknown>) =>
    compactSearch({
      error: optionalString(search.error),
      redirect: optionalString(search.redirect),
    }),
  loader: loadAuthUiOptions,
  head: () => ({ meta: [{ title: withBrand(COPY.metaTitle, templateConfig.app.name) }] }),
  component: LoginPage,
})

function enabledModes(options: AuthUiOptions): Mode[] {
  return [
    ...(options.emailPassword ? (['password'] as const) : []),
    ...(options.emailOtp ? (['otp'] as const) : []),
    ...(options.magicLink ? (['magicLink'] as const) : []),
  ]
}

function LoginPage() {
  const options = Route.useLoaderData()
  const search = Route.useSearch()
  const { lastMethod, error: callbackError } = useVisitorHints(options, search.error)
  const invitation = useInvitationSearch(options, search.redirect)
  const modes = enabledModes(options)
  // 上次用邮箱类方式登录时默认展开该方式；OAuth 在按钮上标出。访客自己选过之后只看访客的选择
  const lastMode = lastMethod ? LAST_METHOD_MODE[lastMethod] : undefined
  const [chosen, setMode] = useState<Mode>()
  const mode = chosen ?? (lastMode && modes.includes(lastMode) ? lastMode : modes[0])
  const otherModes = modes.filter((m) => m !== mode)
  const hasAny = modes.length > 0 || options.oauth.length > 0
  // 密码通过、账号开了两步验证时在原位显示第二步；第二步作废后带着邮箱与原因回到密码步骤
  const [secondStepFor, setSecondStepFor] = useState<string | null>(null)
  const [passwordStart, setPasswordStart] = useState<PasswordStart>({ email: '', error: null })

  if (secondStepFor !== null)
    return (
      <AuthLayout title={m.auth_two_factor_title()}>
        <TwoFactorSignIn
          siteKey={options.turnstileSiteKey}
          onBack={(error) => {
            setPasswordStart({ email: secondStepFor, error })
            setMode('password')
            setSecondStepFor(null)
          }}
        />
      </AuthLayout>
    )

  return (
    <AuthLayout
      title={COPY.title}
      footer={
        options.emailPassword ? (
          <p>
            {COPY.noAccount}{' '}
            <Link to="/register" search={invitation} className={authLinkClassName}>
              {COPY.register}
            </Link>
          </p>
        ) : null
      }
    >
      {callbackError ? <FormAlert message={authErrorMessage(callbackError)} /> : null}
      {!hasAny ? <FormAlert message={COPY.noMethods} /> : null}

      {/* 第三方登录放在最上方：一键入口优先，邮箱表单作为备选 */}
      {options.oauth.length > 0 ? (
        <div className="grid gap-2">
          {options.oauth.map((provider) => (
            <OAuthButton key={provider} provider={provider} lastUsed={lastMethod === provider} />
          ))}
        </div>
      ) : null}
      {options.oauth.length > 0 && mode !== undefined ? (
        <AuthDivider>{m.auth_divider_email()}</AuthDivider>
      ) : null}

      {lastMode !== undefined && mode === lastMode ? (
        <div className="flex justify-end">
          <LastUsedBadge />
        </div>
      ) : null}
      {mode === 'password' ? (
        <PasswordSignIn
          siteKey={options.turnstileSiteKey}
          start={passwordStart}
          invitation={invitation}
          onTwoFactor={setSecondStepFor}
        />
      ) : null}
      {mode === 'otp' ? (
        <OtpSignIn siteKey={options.turnstileSiteKey} onTwoFactor={setSecondStepFor} />
      ) : null}
      {mode === 'magicLink' ? <MagicLinkSignIn siteKey={options.turnstileSiteKey} /> : null}

      {otherModes.length > 0 ? (
        <>
          <AuthDivider>{COPY.or}</AuthDivider>
          <div className="grid gap-2">
            {otherModes.map((other) => (
              <Button key={other} type="button" variant="outline" onClick={() => setMode(other)}>
                {COPY.modes[other]}
              </Button>
            ))}
          </div>
        </>
      ) : null}
    </AuthLayout>
  )
}

const emailSchema = () => z.email(COPY.invalidEmail)

/** 从第二步返回密码步骤时带回的邮箱与原因；首次打开时为空 */
interface PasswordStart {
  readonly email: string
  readonly error: string | null
}

function PasswordSignIn({
  siteKey,
  start,
  invitation,
  onTwoFactor,
}: {
  siteKey: string | null
  start: PasswordStart
  invitation: { redirect?: string }
  onTwoFactor: (email: string) => void
}) {
  const turnstile = useTurnstile(siteKey, 'sign-in')
  const { error, setError, run } = useAuthRequest(turnstile, start.error)
  const form = useAppForm({
    defaultValues: { email: start.email, password: '' },
    validators: {
      onSubmit: z.object({
        email: emailSchema(),
        password: z.string().min(1, COPY.passwordRequired),
      }),
    },
    onSubmit: async ({ value }) => {
      const data = await run((headers) =>
        authClient().signIn.email({
          ...value,
          // Verification links and successful sign-in resume the same local destination.
          callbackURL: signInCallbackURL(),
          fetchOptions: { headers },
        }),
      )
      if (data)
        finishSignIn(data, (pending) =>
          pending === 'two-factor'
            ? onTwoFactor(value.email)
            : setError(AUTH_ERROR_MESSAGES.UNKNOWN),
        )
    },
  })
  return (
    <form.AppForm>
      <form.Form aria-label={COPY.modes.password}>
        <FormAlert message={error} />
        <form.AppField name="email">
          {(field) => <field.TextField label={COPY.email} type="email" autoComplete="email" />}
        </form.AppField>
        <form.AppField name="password">
          {(field) => (
            <field.TextField
              label={COPY.password}
              type="password"
              autoComplete="current-password"
            />
          )}
        </form.AppField>
        {/* 忘记密码贴在密码框下方右侧，比放在页脚更容易被找到。触屏上点击区域只向下扩到 44 高：
            上方紧挨密码框，不能向上扩（设计师 2026-12-02，add-ui-touch-targets 5.8）。只向一侧扩，
            所以不用以控件为中心的 touchHitClass / touchHitYClass；定位只在触屏上加，鼠标设备不变 */}
        <div className="-mt-2 flex justify-end">
          <Link
            to="/forgot-password"
            search={invitation}
            className="pointer-coarse:relative text-muted-foreground text-body underline-offset-4 hover:text-foreground hover:underline pointer-coarse:after:absolute pointer-coarse:after:inset-x-0 pointer-coarse:after:top-0 pointer-coarse:after:min-h-11"
          >
            {COPY.forgotPassword}
          </Link>
        </div>
        {turnstile.widget}
        <form.SubmitButton pendingLabel={COPY.signingIn} disabled={!turnstile.ready}>
          {COPY.signIn}
        </form.SubmitButton>
      </form.Form>
    </form.AppForm>
  )
}

function OtpSignIn({
  siteKey,
  onTwoFactor,
}: {
  siteKey: string | null
  onTwoFactor: (email: string) => void
}) {
  const [email, setEmail] = useState<string | null>(null)
  return email === null ? (
    <OtpRequest siteKey={siteKey} onSent={setEmail} />
  ) : (
    <OtpVerify
      siteKey={siteKey}
      email={email}
      onTwoFactor={onTwoFactor}
      onBack={() => setEmail(null)}
    />
  )
}

function OtpRequest({
  siteKey,
  onSent,
}: {
  siteKey: string | null
  onSent: (email: string) => void
}) {
  const turnstile = useTurnstile(siteKey, 'send-otp')
  const { error, run } = useAuthRequest(turnstile)
  const form = useAppForm({
    defaultValues: { email: '' },
    validators: { onSubmit: z.object({ email: emailSchema() }) },
    onSubmit: async ({ value }) => {
      const data = await run((headers) =>
        authClient().emailOtp.sendVerificationOtp({
          email: value.email,
          type: 'sign-in',
          fetchOptions: { headers },
        }),
      )
      if (data) onSent(value.email)
    },
  })
  return (
    <form.AppForm>
      <form.Form aria-label={COPY.modes.otp}>
        <FormAlert message={error} />
        <form.AppField name="email">
          {(field) => <field.TextField label={COPY.email} type="email" autoComplete="email" />}
        </form.AppField>
        {turnstile.widget}
        <form.SubmitButton pendingLabel={COPY.sendingCode} disabled={!turnstile.ready}>
          {COPY.sendCode}
        </form.SubmitButton>
      </form.Form>
    </form.AppForm>
  )
}

/** 重发验证码的冷却秒数：进入第二步和每次重发成功后重新计时 */
const RESEND_COOLDOWN_SECONDS = 60

/** 倒计时剩余整秒数；按整秒边界刷新，归零后停止 */
function useCooldown(seconds: number) {
  const [until, setUntil] = useState(() => Date.now() + seconds * 1000)
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (now >= until) return
    const timer = setTimeout(() => setNow(Date.now()), (until - now) % 1000 || 1000)
    return () => clearTimeout(timer)
  }, [now, until])
  return {
    remaining: Math.max(0, Math.ceil((until - now) / 1000)),
    restart: () => {
      const start = Date.now()
      setNow(start)
      setUntil(start + seconds * 1000)
    },
  }
}

/**
 * 第二步的重发验证码：走发码接口，人机验证的动作名是 send-otp，不能用登录这一步的令牌。
 * 开启人机验证时点重发才渲染发码用的小组件：等令牌（verifying）与发送中（sending）分开，
 * 拿到令牌只发送一次；小组件加载、渲染或验证失败时按钮恢复可点，再点会换一个新的小组件重试，
 * 留在第二步，邮箱与已输入的验证码不变。进入第二步与每次重发成功后冷却 60 秒。
 */
function useOtpResend(siteKey: string | null, email: string) {
  const [phase, setPhase] = useState<'idle' | 'verifying' | 'sending'>('idle')
  const [instance, setInstance] = useState(0)
  const turnstile = useTurnstile(phase === 'idle' ? null : siteKey, 'send-otp', instance)
  const { error, setError, run } = useAuthRequest(turnstile)
  const cooldown = useCooldown(RESEND_COOLDOWN_SECONDS)
  const send = async () => {
    setPhase('sending')
    const data = await run((headers) =>
      authClient().emailOtp.sendVerificationOtp({
        email,
        type: 'sign-in',
        fetchOptions: { headers },
      }),
    )
    setPhase('idle')
    if (data) cooldown.restart()
  }
  const token = turnstile.token
  // biome-ignore lint/correctness/useExhaustiveDependencies: 只在等令牌阶段拿到令牌时发送一次
  useEffect(() => {
    if (phase === 'verifying' && token) void send()
  }, [phase, token])
  const verifyFailed = phase === 'verifying' && turnstile.failed
  return {
    error,
    setError,
    remaining: cooldown.remaining,
    /** 冷却中、等令牌（未失败）或发送中不可点 */
    disabled:
      cooldown.remaining > 0 || phase === 'sending' || (phase === 'verifying' && !verifyFailed),
    widget: turnstile.widget,
    start: () => {
      setError(null)
      if (!siteKey) {
        void send()
        return
      }
      // 首次点击挂上小组件；失败后再点换一个新的小组件
      if (verifyFailed) setInstance((value) => value + 1)
      setPhase('verifying')
    },
  }
}

function OtpVerify({
  siteKey,
  email,
  onTwoFactor,
  onBack,
}: {
  siteKey: string | null
  email: string
  onTwoFactor: (email: string) => void
  onBack: () => void
}) {
  const turnstile = useTurnstile(siteKey, 'sign-in-otp')
  const { error, setError, run } = useAuthRequest(turnstile)
  const resend = useOtpResend(siteKey, email)
  const form = useAppForm({
    defaultValues: { otp: '' },
    validators: { onSubmit: z.object({ otp: z.string().regex(/^\d{6}$/, COPY.invalidCode) }) },
    onSubmit: async ({ value }) => {
      resend.setError(null)
      const data = await run((headers) =>
        authClient().signIn.emailOtp({ email, otp: value.otp, fetchOptions: { headers } }),
      )
      // 邮箱验证码登录目前不要求第二步（docs/04 §1「两步验证」），Better Auth 以后要求时也不会当成已登录
      if (data)
        finishSignIn(data, (pending) =>
          pending === 'two-factor' ? onTwoFactor(email) : setError(AUTH_ERROR_MESSAGES.UNKNOWN),
        )
    },
  })
  return (
    <form.AppForm>
      <form.Form aria-label={COPY.modes.otp}>
        <StatusAlert>
          {/* 长邮箱没有空格可断，允许在任意位置换行 */}
          <span className="wrap-anywhere">{COPY.codeSent(email)}</span>
        </StatusAlert>
        <FormAlert message={resend.error ?? error} />
        <form.AppField name="otp">
          {(field) => (
            <field.TextField
              label={COPY.code}
              labelAction={
                // 文字按钮贴在标签行右侧：外观高度随文字，触屏点击区由按钮自带的扩展区撑到 44
                <Button
                  type="button"
                  variant="link"
                  className="h-auto px-0 tabular-nums pointer-coarse:h-auto"
                  disabled={resend.disabled}
                  onClick={() => {
                    setError(null)
                    resend.start()
                  }}
                >
                  {resend.remaining > 0 ? COPY.resendCodeIn(resend.remaining) : COPY.resendCode}
                </Button>
              }
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
            />
          )}
        </form.AppField>
        {resend.widget}
        {turnstile.widget}
        <form.SubmitButton pendingLabel={COPY.signingIn} disabled={!turnstile.ready}>
          {COPY.signIn}
        </form.SubmitButton>
        <Button type="button" variant="link" onClick={onBack}>
          {COPY.useAnotherEmail}
        </Button>
      </form.Form>
    </form.AppForm>
  )
}

function MagicLinkSignIn({ siteKey }: { siteKey: string | null }) {
  const turnstile = useTurnstile(siteKey, 'magic-link')
  const { error, run } = useAuthRequest(turnstile)
  const [sentTo, setSentTo] = useState<string | null>(null)
  const form = useAppForm({
    defaultValues: { email: '' },
    validators: { onSubmit: z.object({ email: emailSchema() }) },
    onSubmit: async ({ value }) => {
      const data = await run((headers) =>
        authClient().signIn.magicLink({
          email: value.email,
          // 登录库把回调地址写进邮件链接的查询串，验证时多解码一次（来源校验看的也是多解码后的值），这里先多编码一次 %
          callbackURL: signInCallbackURL().replaceAll('%', '%25'),
          // 失败去处同样会多解码一次，只带语言，不带去处与片段
          errorCallbackURL: loginHref(getLocale()),
          fetchOptions: { headers },
        }),
      )
      if (data) setSentTo(value.email)
    },
  })
  if (sentTo !== null) return <StatusAlert>{COPY.linkSent(sentTo)}</StatusAlert>
  return (
    <form.AppForm>
      <form.Form aria-label={COPY.modes.magicLink}>
        <FormAlert message={error} />
        <form.AppField name="email">
          {(field) => <field.TextField label={COPY.email} type="email" autoComplete="email" />}
        </form.AppField>
        {turnstile.widget}
        <form.SubmitButton pendingLabel={COPY.sendingLink} disabled={!turnstile.ready}>
          {COPY.sendLink}
        </form.SubmitButton>
      </form.Form>
    </form.AppForm>
  )
}

function OAuthButton({
  provider,
  lastUsed,
}: {
  provider: AuthUiOptions['oauth'][number]
  lastUsed: boolean
}) {
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState(false)
  const onClick = async () => {
    setPending(true)
    setError(null)
    // OAuth callbacks use the same validated destination as password and OTP sign-in.
    const { data, error } = await authClient().signIn.social({
      provider,
      callbackURL: signInCallbackURL(),
      errorCallbackURL: signInErrorURL(),
    })
    if (data?.url) {
      window.location.assign(data.url)
      return
    }
    setPending(false)
    setError(authErrorMessage(error))
  }
  return (
    <>
      <Button type="button" variant="outline" disabled={pending} onClick={onClick}>
        {OAUTH_ICONS[provider]}
        {COPY.oauth[provider]}
        {lastUsed ? <LastUsedBadge /> : null}
      </Button>
      <FormAlert message={error} />
    </>
  )
}

// 提供方标识用内联 SVG，避免为两个图标引入图标库；aria-hidden，按钮名称仍取文字
const OAUTH_ICONS: Record<AuthUiOptions['oauth'][number], ReactNode> = {
  google: (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path
        fill="#4285F4"
        d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92a5.06 5.06 0 0 1-2.2 3.32v2.77h3.57c2.08-1.92 3.27-4.74 3.27-8.1Z"
      />
      <path
        fill="#34A853"
        d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84A11 11 0 0 0 12 23Z"
      />
      <path
        fill="#FBBC05"
        d="M5.84 14.1A6.6 6.6 0 0 1 5.5 12c0-.73.13-1.44.34-2.1V7.06H2.18A11 11 0 0 0 1 12c0 1.78.43 3.45 1.18 4.94l3.66-2.84Z"
      />
      <path
        fill="#EA4335"
        d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15A10.6 10.6 0 0 0 12 1 11 11 0 0 0 2.18 7.06l3.66 2.84C6.71 7.31 9.14 5.38 12 5.38Z"
      />
    </svg>
  ),
  github: (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M12 .3a12 12 0 0 0-3.8 23.38c.6.12.83-.26.83-.57L9 21.07c-3.34.72-4.04-1.61-4.04-1.61-.55-1.39-1.34-1.76-1.34-1.76-1.08-.74.09-.73.09-.73 1.2.09 1.83 1.24 1.83 1.24 1.07 1.83 2.81 1.3 3.5 1 .1-.78.42-1.31.76-1.61-2.67-.3-5.47-1.33-5.47-5.93 0-1.31.47-2.38 1.24-3.22-.14-.3-.54-1.52.1-3.18 0 0 1-.32 3.3 1.23a11.5 11.5 0 0 1 6 0c2.28-1.55 3.29-1.23 3.29-1.23.64 1.66.24 2.88.12 3.18a4.65 4.65 0 0 1 1.23 3.22c0 4.61-2.8 5.63-5.48 5.92.42.36.81 1.1.81 2.22l-.01 3.29c0 .32.21.69.82.57A12 12 0 0 0 12 .3Z" />
    </svg>
  ),
}

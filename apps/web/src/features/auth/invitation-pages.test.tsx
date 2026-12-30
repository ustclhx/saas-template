// @vitest-environment happy-dom
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { betterAuth } from 'better-auth'
import { memoryAdapter } from 'better-auth/adapters/memory'
import { afterEach, expect, it, vi } from 'vitest'
import { m } from '../../paraglide/messages.js'
import {
  baseLocale,
  getLocale,
  locales,
  localizeHref,
  overwriteGetLocale,
} from '../../paraglide/runtime.js'
import { Route as ForgotPassword } from '../../routes/(auth)/forgot-password.tsx'
import { Route as Login } from '../../routes/(auth)/login.tsx'
import { Route as Register } from '../../routes/(auth)/register.tsx'
import { Route as ResetPassword } from '../../routes/(auth)/reset-password.tsx'
import { Route as VerifyEmail } from '../../routes/(auth)/verify-email.tsx'
import { otherLocale } from '../i18n/test-locales.ts'
import { invitationHref } from './login-href.ts'
import { mailReturnURL } from './session-end.ts'

// 从邀请来、还没注册的人在登录、注册、验证邮箱几页之间走，邀请不能丢。

vi.mock('./options.functions.ts', () => ({
  loadAuthUiOptions: async () => ({
    emailPassword: true,
    emailOtp: true,
    magicLink: true,
    oauth: [],
    turnstileSiteKey: null,
  }),
}))
// 菜单本身由 language-controls.test.tsx 覆盖，这里只看各页交给它的参数
vi.mock('../i18n/language-controls.tsx', () => ({
  LanguageControls: ({ query }: { query: (locale: string) => string }) => (
    <output data-testid="language-query">{query(baseLocale)}</output>
  ),
}))

const api = vi.hoisted(() => ({ resetPassword: vi.fn() }))
vi.mock('./auth-client.ts', () => ({ authClient: () => api }))

const ID = '01900000-0000-7000-8000-000000000001'

afterEach(() => {
  cleanup()
  overwriteGetLocale(() => baseLocale)
})

async function open(url: string) {
  const root = createRootRoute()
  const pages = [
    ['login', Login],
    ['register', Register],
    ['verify-email', VerifyEmail],
    ['forgot-password', ForgotPassword],
    ['reset-password', ResetPassword],
  ] as const
  const routeTree = root.addChildren(
    pages.map(([path, route]) =>
      // 与生成的路由树（routeTree.gen.ts）相同的挂法
      (route as unknown as typeof Login).update({
        id: `/(auth)/${path}`,
        path: `/${path}`,
        getParentRoute: () => root,
      } as never),
    ),
  )
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [url] }),
  })
  render(<RouterProvider router={router as never} />)
}

const linkTo = async (name: string) => {
  const link = await screen.findByRole('link', { name })
  const url = new URL(link.getAttribute('href') ?? '', 'http://localhost')
  return { path: url.pathname, query: Object.fromEntries(url.searchParams) }
}

it.each([...locales])('登录、注册、验证结果页互相跳转都带着同一份邀请：%s', async (locale) => {
  const page = invitationHref(locale, ID)
  const query = `?redirect=${encodeURIComponent(page)}`
  const kept = { redirect: page }
  await open(`/login${query}`)
  expect(await linkTo(m.auth_sign_up())).toEqual({ path: '/register', query: kept })
  expect(await linkTo(m.auth_forgot_password_link())).toEqual({
    path: '/forgot-password',
    query: kept,
  })
  cleanup()
  await open(`/register${query}`)
  expect(await linkTo(m.auth_sign_in())).toEqual({ path: '/login', query: kept })
  cleanup()
  await open(`/verify-email${query}`)
  const next = await screen.findByRole('link', { name: m.auth_continue() })
  expect(next.getAttribute('href')).toBe(page)
  cleanup()
  await open(`/verify-email${query}&error=TOKEN_EXPIRED`)
  expect(await linkTo(m.auth_back_to_sign_in())).toEqual({ path: '/login', query: kept })
  cleanup()
  await open(`/forgot-password${query}`)
  expect(await linkTo(m.auth_back_to_sign_in())).toEqual({ path: '/login', query: kept })
  cleanup()
  // 链接失效：重新申请与返回登录都带着
  await open(`/reset-password${query}&error=INVALID_TOKEN`)
  expect(await linkTo(m.auth_request_a_new_link())).toEqual({
    path: '/forgot-password',
    query: kept,
  })
  expect(await linkTo(m.auth_back_to_sign_in())).toEqual({ path: '/login', query: kept })
  cleanup()
  // 重置成功后的「登录」
  await open(`/reset-password${query}&token=T`)
  api.resetPassword.mockResolvedValue({ data: { status: true }, error: null })
  for (const label of [m.auth_new_password(), m.auth_confirm_new_password()])
    fireEvent.change(await screen.findByLabelText(label), {
      target: { value: 'long-enough-password' },
    })
  fireEvent.click(screen.getByRole('button', { name: m.auth_update_password() }))
  expect(await linkTo(m.auth_sign_in())).toEqual({ path: '/login', query: kept })
})

// 只编译一种语言时页面没有语言菜单
it
  .skipIf(!otherLocale)
  .each(['login', 'register', 'verify-email', 'forgot-password', 'reset-password'])(
  '切换语言带着邀请与错误码，不带令牌：%s',
  async (path) => {
    const page = invitationHref(otherLocale ?? baseLocale, ID)
    await open(`/${path}?redirect=${encodeURIComponent(page)}&token=SECRET&error=TOKEN_EXPIRED`)
    const query = (await screen.findByTestId('language-query')).textContent ?? ''
    expect(Object.fromEntries(new URLSearchParams(query))).toEqual({
      redirect: invitationHref(baseLocale, ID),
      error: 'TOKEN_EXPIRED',
    })
  },
)

it('不是邀请的去处不带到注册与忘记密码页，站外地址哪里都不带', async () => {
  for (const target of ['/app/u-1/settings', `https://evil.example/accept-invitation?id=${ID}`]) {
    const query = `?redirect=${encodeURIComponent(target)}`
    await open(`/login${query}`)
    expect((await linkTo(m.auth_sign_up())).query).toEqual({})
    expect((await linkTo(m.auth_forgot_password_link())).query).toEqual({})
    cleanup()
    await open(`/verify-email${query}`)
    const next = await screen.findByRole('link', { name: m.auth_continue() })
    expect(next.getAttribute('href')).toBe('/app')
    cleanup()
  }
})

// 真实的登录库加内存数据库：回跳地址写进验证邮件，点开后原样取出来
it.each([...locales])('验证邮件点开后带着邀请到结果页，链接失效也不丢：%s', async (locale) => {
  overwriteGetLocale(() => locale)
  const page = invitationHref(getLocale(), ID)
  const origin = 'https://app.example.com'
  window.history.replaceState(
    null,
    '',
    localizeHref(`/register?redirect=${encodeURIComponent(page)}`, { locale }),
  )
  let mailed = ''
  const auth = betterAuth({
    baseURL: origin,
    secret: 'test-secret-test-secret-test-secret-1',
    database: memoryAdapter({ user: [], session: [], account: [], verification: [] }),
    logger: { disabled: true },
    // 登录库在测试环境默认不校验回跳地址，打开才与线上一致
    advanced: { disableOriginCheck: false },
    emailAndPassword: { enabled: true, requireEmailVerification: true },
    emailVerification: {
      sendOnSignUp: true,
      autoSignInAfterVerification: true,
      sendVerificationEmail: async ({ url }) => {
        mailed = url
      },
    },
  })
  const sent = await auth.handler(
    new Request(`${origin}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({
        name: 'A',
        email: 'a@example.com',
        password: 'long-enough-password',
        callbackURL: mailReturnURL('/verify-email'),
      }),
    }),
  )
  expect(sent.status).toBe(200)
  const result = async (link: URL) => {
    const response = await auth.handler(new Request(link))
    expect(response.status).toBe(302)
    const url = new URL(response.headers.get('location') ?? '', origin)
    expect(url.pathname).toBe(localizeHref('/verify-email', { locale }))
    return Object.fromEntries(url.searchParams)
  }
  const invalid = new URL(mailed)
  invalid.searchParams.set('token', 'invalid')
  expect(await result(invalid)).toEqual({ redirect: page, error: 'INVALID_TOKEN' })
  expect(await result(new URL(mailed))).toEqual({ redirect: page })
})

it.each([...locales])('重置邮件点开后带着邀请到重置页，链接失效也不丢：%s', async (locale) => {
  overwriteGetLocale(() => locale)
  const page = invitationHref(getLocale(), ID)
  const origin = 'https://app.example.com'
  window.history.replaceState(
    null,
    '',
    localizeHref(`/forgot-password?redirect=${encodeURIComponent(page)}`, { locale }),
  )
  let mailed = ''
  const auth = betterAuth({
    baseURL: origin,
    secret: 'test-secret-test-secret-test-secret-1',
    database: memoryAdapter({ user: [], session: [], account: [], verification: [] }),
    logger: { disabled: true },
    // 登录库在测试环境默认不校验回跳地址，打开才与线上一致
    advanced: { disableOriginCheck: false },
    emailAndPassword: {
      enabled: true,
      sendResetPassword: async ({ url }) => {
        mailed = url
      },
    },
  })
  const post = (path: string, body: object) =>
    auth.handler(
      new Request(`${origin}/api/auth${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin },
        body: JSON.stringify(body),
      }),
    )
  const email = 'a@example.com'
  await post('/sign-up/email', { email, password: 'fixture-password-1', name: 'A' })
  const redirectTo = mailReturnURL('/reset-password')
  expect((await post('/request-password-reset', { email, redirectTo })).status).toBe(200)
  const result = async (link: string) => {
    const response = await auth.handler(new Request(link))
    expect(response.status).toBe(302)
    const url = new URL(response.headers.get('location') ?? '', origin)
    expect([url.origin, url.pathname]).toEqual([
      origin,
      localizeHref('/reset-password', { locale }),
    ])
    return Object.fromEntries(url.searchParams)
  }
  expect(await result(mailed)).toEqual({ redirect: page, token: expect.any(String) })
  expect(await result(mailed.replace(/reset-password\/[^?]+/, 'reset-password/invalid'))).toEqual({
    redirect: page,
    error: 'INVALID_TOKEN',
  })

  // 登录库只收站内地址：带着合格邀请的站外回跳照样拒绝，邮件里的回跳被改过也一样
  const query = redirectTo.slice(redirectTo.indexOf('?'))
  for (const evil of [
    `https://evil.example/reset-password${query}`,
    `//evil.example/reset-password${query}`,
    `/\\evil.example/reset-password${query}`,
    `/%2fevil.example/reset-password${query}`,
    `javascript:alert(1)${query}`,
  ]) {
    mailed = ''
    expect((await post('/request-password-reset', { email, redirectTo: evil })).status).toBe(403)
    expect(mailed).toBe('')
    const link = `${origin}/api/auth/reset-password/T?callbackURL=${encodeURIComponent(evil)}`
    expect((await auth.handler(new Request(link))).status).toBe(403)
  }
})

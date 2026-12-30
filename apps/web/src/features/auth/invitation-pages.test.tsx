// @vitest-environment happy-dom
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router'
import { cleanup, render, screen } from '@testing-library/react'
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
import { Route as Login } from '../../routes/(auth)/login.tsx'
import { Route as Register } from '../../routes/(auth)/register.tsx'
import { Route as VerifyEmail } from '../../routes/(auth)/verify-email.tsx'
import { invitationHref } from './login-href.ts'
import { verifyEmailURL } from './session-end.ts'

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
vi.mock('../i18n/language-controls.tsx', () => ({ LanguageControls: () => null }))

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
})

it('不是邀请的去处不带到注册页，站外地址哪里都不带', async () => {
  for (const target of ['/app/u-1/settings', `https://evil.example/accept-invitation?id=${ID}`]) {
    const query = `?redirect=${encodeURIComponent(target)}`
    await open(`/login${query}`)
    expect((await linkTo(m.auth_sign_up())).query).toEqual({})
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
        callbackURL: verifyEmailURL(),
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

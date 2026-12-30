// @vitest-environment happy-dom
import { betterAuth } from 'better-auth'
import { memoryAdapter } from 'better-auth/adapters/memory'
import { magicLink } from 'better-auth/plugins'
import { expect, it } from 'vitest'
import { getLocale, locales, localizeHref, overwriteGetLocale } from '../../paraglide/runtime.js'
import { loginHref } from './login-href.ts'

// 真实的登录库加内存数据库：魔法链接的失败去处会原样写进邮件，验证失败时再从邮件链接里取出来。
// 登录页传的是不是这个地址，由 sign-in-outcome.test.ts 的扫描核对。

const ORIGIN = 'https://app.example.com'

it.each([...locales])('邮件里的失败去处只有登录页路径，失效后回到同一语言：%s', async (locale) => {
  overwriteGetLocale(() => locale)
  const login = localizeHref('/login', { locale })
  window.history.replaceState(
    null,
    '',
    `${login}?redirect=${encodeURIComponent('/app/u-1?tab=a&filter=one%26two')}#fragment-marker`,
  )
  let mailed = ''
  const auth = betterAuth({
    baseURL: ORIGIN,
    secret: 'test-secret-test-secret-test-secret-1',
    database: memoryAdapter({ user: [], session: [], account: [], verification: [] }),
    logger: { disabled: true },
    // 登录库在测试环境默认不校验回跳地址，打开才与线上一致
    advanced: { disableOriginCheck: false },
    plugins: [
      magicLink({
        sendMagicLink: ({ url }) => {
          mailed = url
        },
      }),
    ],
  })
  const sent = await auth.handler(
    new Request(`${ORIGIN}/api/auth/sign-in/magic-link`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ORIGIN },
      body: JSON.stringify({
        email: 'a@example.com',
        callbackURL: '/app',
        errorCallbackURL: loginHref(getLocale()),
      }),
    }),
  )
  expect(sent.status).toBe(200)
  const link = new URL(mailed)
  expect(link.searchParams.get('errorCallbackURL')).toBe(login)
  expect(decodeURIComponent(mailed)).not.toMatch(/redirect=|marker/)

  link.searchParams.set('token', 'invalid')
  const failed = await auth.handler(new Request(link))
  expect(failed.status).toBe(302)
  expect(new URL(failed.headers.get('location') ?? '', ORIGIN).href).toBe(
    `${ORIGIN}${login}?error=INVALID_TOKEN`,
  )
})

it.each([...locales])('找回密码邮件的链接回到同一语言的重置页，失效时也是：%s', async (locale) => {
  overwriteGetLocale(() => locale)
  const reset = localizeHref('/reset-password', { locale })
  let mailed = ''
  const auth = betterAuth({
    baseURL: ORIGIN,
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
      new Request(`${ORIGIN}/api/auth${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN },
        body: JSON.stringify(body),
      }),
    )
  const email = 'a@example.com'
  await post('/sign-up/email', { email, password: 'fixture-password-1', name: 'A' })
  // 找回密码页传的就是这个写法，由 sign-in-outcome.test.ts 的扫描核对
  await post('/request-password-reset', {
    email,
    redirectTo: loginHref(getLocale(), '/reset-password'),
  })
  const opened = async (link: string) => {
    const response = await auth.handler(new Request(link))
    return new URL(response.headers.get('location') ?? '', ORIGIN)
  }
  const page = await opened(mailed)
  expect(page.pathname).toBe(reset)
  expect(page.searchParams.get('token')).toBeTruthy()
  const expired = await opened(mailed.replace(/reset-password\/[^?]+/, 'reset-password/invalid'))
  expect(`${expired.pathname}${expired.search}`).toBe(`${reset}?error=INVALID_TOKEN`)
})

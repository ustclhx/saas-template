import { randomUUID } from 'node:crypto'
import { expect, type Page, test } from '@playwright/test'
import templateConfig from '../../../template.config.ts'
import {
  emailLink,
  hydrated,
  login,
  loginOtp,
  message,
  register,
  simulateClientIp,
} from './fixtures.ts'
import { defaultLocale, localePath, otherLocales } from './locales.ts'
import { stubTurnstile } from './turnstile.ts'

const invitation = '/accept-invitation?id=01900000-0000-7000-8000-000000000001'
const invitations = [invitation, ...otherLocales.map((locale) => localePath(locale, invitation))]
for (const redirect of [
  ...invitations,
  'https://evil.example',
  '//evil.example',
  `${invitation}&next=https://evil.example`,
]) {
  test(`OAuth initiation validates callback destination: ${redirect}`, async ({ page }) => {
    test.skip(!templateConfig.auth.oauth.includes('google'), 'auth.oauth 未包含 google')
    await stubTurnstile(page)
    // Only the external provider exchange is mocked; no claim of provider verification.
    let callback = ''
    await page.route('**/api/auth/sign-in/social', async (route) => {
      callback = route.request().postDataJSON().callbackURL
      await route.fulfill({ json: { url: '/login?error=ACCESS_DENIED' } })
    })
    await page.goto(`/login?redirect=${encodeURIComponent(redirect)}`)
    await page.getByRole('button', { name: 'Continue with Google' }).click()
    await expect(page).toHaveURL(/error=ACCESS_DENIED/)
    expect(callback).toBe(invitations.includes(redirect) ? redirect : '/app')
  })
}

test('magic-link initiation resumes the validated invitation', async ({ page }) => {
  test.skip(!templateConfig.auth.magicLink, 'auth.magicLink 已关闭')
  await stubTurnstile(page)
  let callback = ''
  await page.route('**/api/auth/sign-in/magic-link', async (route) => {
    callback = route.request().postDataJSON().callbackURL
    await route.fulfill({ json: { status: true } })
  })
  await page.goto(`/login?redirect=${encodeURIComponent(invitation)}`)
  await page.getByRole('button', { name: message('auth_sign_in_with_magic_link') }).click()
  await page.getByLabel('Email', { exact: true }).fill('callback@example.com')
  await page.getByRole('button', { name: message('auth_send_magic_link') }).click()
  await expect(page.getByRole('status')).toContainText('Check callback@example.com')
  expect(callback).toBe(invitation)
})

// 未登录打开需要登录的页面：登录后回到原页，含查询参数与页内位置
const loginFor = (path: string, locale = defaultLocale) =>
  localePath(locale, `/login?redirect=${encodeURIComponent(path)}`)
const relative = (url: string) => {
  const { pathname, search, hash } = new URL(url)
  return `${pathname}${search}${hash}`
}

test('未登录打开各级页面都带上原地址，后台照旧 404', async ({ request }) => {
  const paths = [
    '/app',
    '/app/no-session',
    '/app/no-session/settings',
    '/app/no-session/settings?from=mail&x=%2F%2Fevil.example',
    '/account',
    '/account?error=INVALID_TOKEN',
    ...(templateConfig.credits.enabled ? ['/app/no-session/usage'] : []),
    ...(templateConfig.billing.enabled ? ['/app/no-session/billing'] : []),
  ]
  for (const path of paths) {
    const response = await request.get(path, { maxRedirects: 0 })
    expect([path, response.status(), response.headers().location]).toEqual([
      path,
      307,
      loginFor(path),
    ])
  }
  if (templateConfig.billing.enabled) {
    // 取消支付的回跳不带编号，照常带回；路由先把 true 规范成带引号的字符串，再转登录页
    const canceled = '/app/no-session/billing-return?provider=paypal&canceled='
    const response = await request.get(`${canceled}true`)
    expect(relative(response.url())).toBe(loginFor(`${canceled}%22true%22`))
  }
  for (const path of [
    '/app/%2f%2fevil.example',
    '/app/%5cevil.example',
    // 带令牌或过长的原地址不进登录页地址
    '/app/no-session/chat/context?token=T',
    '/app/no-session/billing-return?provider=paypal&token=T',
    '/app/no-session/billing-return?provider=paypal&subscription_id=I-1&ba_token=BA-1',
    `/app/no-session?q=${'a'.repeat(2000)}`,
  ]) {
    const response = await request.get(path, { maxRedirects: 0 })
    expect(response.headers().location ?? '').not.toContain('redirect=')
  }
  // 后台不向未登录访客透露存在
  expect((await request.get('/admin/users', { maxRedirects: 0 })).status()).toBe(404)
})

test('其他语言进该语言的登录页，目标不带语言前缀', async ({ page, baseURL }) => {
  const [locale] = otherLocales
  test.skip(!locale, '没有启用其他语言')
  if (!locale) return
  await page
    .context()
    .addCookies([{ name: 'PARAGLIDE_LOCALE', value: locale, url: baseURL ?? page.url() }])
  await page.goto('/app/no-session/settings?a=1#members')
  await expect
    .poll(() => relative(page.url()))
    .toBe(`${loginFor('/app/no-session/settings?a=1', locale)}#members`)
  await expect(page.locator('html')).toHaveAttribute('lang', locale)
})

/** 清掉会话后打开页面，等到带着原地址的登录页，返回登录页地址 */
async function openSignedOut(page: Page, path: string) {
  await page.context().clearCookies()
  // 与当前页只差 # 的地址浏览器不会重新请求，先离开本页
  await page.goto('about:blank')
  await page.goto(path)
  const [address = '', hash] = path.split('#')
  await expect
    .poll(() => relative(page.url()))
    .toBe(`${loginFor(address)}${hash ? `#${hash}` : ''}`)
  return page.url()
}

async function newAccount(page: Page) {
  await simulateClientIp(page)
  await stubTurnstile(page)
  const email = `return-${randomUUID()}@example.com`
  await register(page, email)
  return { email, home: new URL(page.url()).pathname }
}

test('密码与验证码登录后回到原页，含查询参数与页内位置', async ({ page }) => {
  test.slow()
  const { email, home } = await newAccount(page)
  const target = `${home}/settings?from=mail&q=a%20b%26c#members`
  await login(page, email, await openSignedOut(page, target))
  await expect.poll(() => relative(page.url())).toBe(target)

  if (!templateConfig.auth.emailOtp) return
  await loginOtp(page, email, await openSignedOut(page, target))
  await expect.poll(() => relative(page.url())).toBe(target)
})

test('第三方登录带着原页去，失败回登录页仍保留', async ({ page }) => {
  test.skip(!templateConfig.auth.oauth.includes('google'), 'auth.oauth 未包含 google')
  await stubTurnstile(page)
  // 只替换与第三方的交换；回跳由 Better Auth 按这里传的地址完成
  let sent: { callbackURL?: string; errorCallbackURL?: string } = {}
  await page.route('**/api/auth/sign-in/social', async (route) => {
    sent = route.request().postDataJSON()
    await route.fulfill({ json: { url: '/robots.txt' } })
  })
  const target = '/app/no-session/settings?from=mail'
  await openSignedOut(page, `${target}#members`)
  await page.getByRole('button', { name: message('auth_continue_with_google') }).click()
  await expect(page).toHaveURL(/\/robots\.txt$/)
  expect(sent.callbackURL).toBe(`${target}#members`)
  expect(sent.errorCallbackURL).toBe(`${loginFor(target)}#members`)
})

test('站内跳转时会话已失效：登录后到要去的页面，不是函数地址或跳转前的页面', async ({ page }) => {
  test.slow()
  const { email, home } = await newAccount(page)
  await hydrated(page)
  await page.context().clearCookies()
  await page.locator(`a[href="${home}/settings"]`).first().click()
  // 冷启动的 dev 服务器首次编译该页较慢
  await expect
    .poll(() => relative(page.url()), { timeout: 30_000 })
    .toBe(loginFor(`${home}/settings`))
  await login(page, email, page.url())
  await expect.poll(() => relative(page.url())).toBe(`${home}/settings`)
})

test('没有权限的空间：登录后照旧显示找不到，与不存在的空间相同', async ({ page }) => {
  test.slow()
  const { email } = await newAccount(page)
  await login(page, email, await openSignedOut(page, '/app/not-mine/settings'))
  await expect(page).toHaveURL(/\/app\/not-mine\/settings$/)
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(
    message('app_workspace_not_found'),
    { timeout: 30_000 },
  )
})

test('魔法链接登录后回到原页', async ({ page }) => {
  test.skip(!templateConfig.auth.magicLink, 'auth.magicLink 已关闭')
  test.slow()
  const { email, home } = await newAccount(page)
  const target = `${home}/settings?from=mail&q=a%20b%26c%23d#members`
  await openSignedOut(page, target)
  await page.getByRole('button', { name: message('auth_sign_in_with_magic_link') }).click()
  await page.getByLabel(message('auth_email'), { exact: true }).fill(email)
  await page.getByRole('button', { name: message('auth_send_magic_link') }).click()
  await expect(page.getByRole('status')).toBeVisible()
  await page.goto(await emailLink(email, 'magic-link'))
  await expect.poll(() => relative(page.url())).toBe(target)
})

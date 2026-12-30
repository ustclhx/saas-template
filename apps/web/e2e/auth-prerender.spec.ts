import { type Browser, expect, type Page, test } from '@playwright/test'
import templateConfig from '../../../template.config.ts'
import { LAST_LOGIN_METHOD_COOKIE } from '../src/features/auth/options.ts'
import { isPrerenderedAuthPage } from '../src/features/marketing/prerender.ts'
import { hydrated, message } from './fixtures.ts'
import { defaultLocale, enabledLocales, localePath } from './locales.ts'
import { stubTurnstile } from './turnstile.ts'

/**
 * 预渲染登录页的浏览器行为（add-front-worker 1.6）：静态 HTML 对所有访客相同，「上次使用」与 `?error=` 在脚本就绪后读出。
 * 开发服务器按同一份清单渲染，HTML 内容与构建产物相同；动态页（清单外、自托管）的 HTML 里直接带着这两项，结果一样。
 */
const { auth } = templateConfig
const prerendered = (path: string) =>
  isPrerenderedAuthPage(path, enabledLocales, defaultLocale, templateConfig)

/** 打开登录页并收集水合报错；`method` 为浏览器记住的上次登录方式 */
async function openLogin(
  browser: Browser,
  baseURL: string | undefined,
  { locale, method, search = '' }: { locale: string; method?: string; search?: string },
) {
  const context = await browser.newContext(baseURL ? { baseURL } : {})
  const page = await context.newPage()
  await stubTurnstile(page)
  if (method)
    await context.addCookies([
      { name: LAST_LOGIN_METHOD_COOKIE, value: method, url: baseURL ?? 'http://localhost' },
    ])
  const problems: string[] = []
  page.on('pageerror', (error) => problems.push(error.message))
  page.on('console', (entry) => {
    if (entry.type() === 'error' && /hydrat|did not match|didn't match/i.test(entry.text()))
      problems.push(entry.text())
  })
  const response = await page.goto(`${localePath(locale, '/login')}${search}`)
  const html = (await response?.text()) ?? ''
  await hydrated(page)
  return { page, html, problems, close: () => context.close() }
}

const otpForm = (page: Page, locale: string) =>
  page.getByRole('form', { name: message('auth_sign_in_with_email_code', locale) })

// 首次打开要等开发服务器编译整页，先预热，不占用用例的时限
test.beforeAll(async ({ browser, baseURL }) => {
  test.setTimeout(180_000)
  const page = await browser.newPage(baseURL ? { baseURL } : {})
  await page.goto('/login', { timeout: 120_000 })
  await expect(page.locator('html[data-hydrated]')).toBeAttached({ timeout: 120_000 })
  await page.close()
})

for (const locale of enabledLocales) {
  test(`上次用邮箱验证码：脚本就绪后选中并标出，开始输入后不再切换：${locale}`, async ({
    browser,
    baseURL,
  }) => {
    test.skip(!auth.emailOtp || !auth.emailPassword, '需要密码与邮箱验证码两种方式')
    const { page, html, problems, close } = await openLogin(browser, baseURL, {
      locale,
      method: 'email-otp',
    })
    const badge = message('auth_last_used', locale)
    if (prerendered(localePath(locale, '/login'))) expect(html).not.toContain(badge)
    const form = otpForm(page, locale)
    await expect(form).toBeVisible()
    await expect(page.getByText(badge, { exact: true })).toHaveCount(1)
    const email = form.getByLabel(message('auth_email', locale))
    await email.fill('typing@example.com')
    // Cookie 之后变了（如另一标签页换方式登录）也不影响正在填的表单
    await page
      .context()
      .addCookies([
        { name: LAST_LOGIN_METHOD_COOKIE, value: 'email', url: baseURL ?? 'http://localhost' },
      ])
    await email.pressSequentially('x')
    await expect(form).toBeVisible()
    await expect(email).toHaveValue('typing@example.comx')
    expect(problems).toEqual([])
    await close()
  })

  test(`上次用第三方登录：标在对应按钮上：${locale}`, async ({ browser, baseURL }) => {
    test.skip(!auth.oauth.includes('google'), 'auth.oauth 未包含 google')
    const { page, problems, close } = await openLogin(browser, baseURL, {
      locale,
      method: 'google',
    })
    const button = page.getByRole('button', {
      name: message('auth_continue_with_google', locale),
    })
    await expect(button).toContainText(message('auth_last_used', locale))
    expect(problems).toEqual([])
    await close()
  })

  test(`在第三方取消授权：回到同一语言的登录页，再次登录仍回到原来的目标：${locale}`, async ({
    browser,
    baseURL,
  }) => {
    test.skip(!auth.oauth.includes('google'), 'auth.oauth 未包含 google')
    const target = '/app/u-1?tab=a'
    const login = localePath(locale, '/login')
    const { page, problems, close } = await openLogin(browser, baseURL, {
      locale,
      search: `?redirect=${encodeURIComponent(target)}#notifications`,
    })
    // 授权页换成立即取消：state 来自登录接口，回调与错误跳转都由真实的服务端处理
    await page.route('https://accounts.google.com/**', (route) => {
      const state = new URL(route.request().url()).searchParams.get('state') ?? ''
      const back = `${new URL(page.url()).origin}/api/auth/callback/google?${new URLSearchParams({ error: 'access_denied', state })}`
      return route.fulfill({
        contentType: 'text/html',
        body: `<script>location.replace(${JSON.stringify(back)})</script>`,
      })
    })
    const button = page.getByRole('button', {
      name: message('auth_continue_with_google', locale),
    })
    await button.click()
    await page.waitForURL((url) => url.searchParams.has('error'))
    const url = new URL(page.url())
    expect(url.pathname).toBe(login)
    expect(url.searchParams.get('redirect')).toBe(target)
    expect(url.hash).toBe('#notifications')
    const denied = message('auth_error_access_denied', locale)
    const html = await (await page.request.get(page.url())).text()
    if (prerendered(login)) expect(html).not.toContain(denied)
    await hydrated(page)
    await expect(page.getByRole('alert')).toHaveText(denied)
    let again: Record<string, string> = {}
    await page.route('**/api/auth/sign-in/social', async (route) => {
      again = route.request().postDataJSON()
      await route.fulfill({ status: 400, json: { code: 'STOP' } })
    })
    await button.click()
    await expect.poll(() => again.callbackURL).toBe(`${target}#notifications`)
    // 不合格的目标不带回去
    await page.goto(`${login}?redirect=${encodeURIComponent('https://evil.example/app')}`)
    await hydrated(page)
    again = {}
    await button.click()
    await expect.poll(() => again.errorCallbackURL).toBe(login)
    expect(problems).toEqual([])
    await close()
  })

  test(`站内回到登录类页面时，读取选项的请求不带查询串与片段：${locale}`, async ({
    browser,
    baseURL,
  }) => {
    const context = await browser.newContext(baseURL ? { baseURL } : {})
    const page = await context.newPage()
    await stubTurnstile(page)
    const requests: string[] = []
    page.on('request', (request) => {
      if (request.url().includes('/_serverFn/'))
        requests.push(decodeURIComponent(`${request.url()} ${request.postData() ?? ''}`))
    })
    for (const path of ['/login', '/register', '/forgot-password']) {
      const address = localePath(locale, path)
      // 登录页只在开放密码注册时有注册链接（routes/(auth)/login.tsx），没有时从站名回首页离开
      const exit =
        path === '/login' && !auth.emailPassword
          ? `a[href="${localePath(locale, '/')}"]`
          : 'a[href$="/login"], a[href$="/register"]'
      await page.goto(`${address}?redirect=query-marker#hash-marker`)
      await hydrated(page)
      // 打开时不发这条请求；离开再返回，由路由在站内重新读取
      await page.locator(exit).first().click()
      await page.waitForURL((url) => url.pathname !== address)
      requests.length = 0
      await page.goBack()
      await page.waitForURL(`**${address}?redirect=query-marker#hash-marker`)
      await expect.poll(() => requests.some((request) => request.includes(address))).toBe(true)
      expect(requests.filter((request) => request.includes('marker'))).toEqual([])
    }
    await context.close()
  })
}

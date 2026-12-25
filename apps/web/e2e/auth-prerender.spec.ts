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

  test(`登录失败回到登录页：显示错误提示，再次登录仍回到原来的目标页：${locale}`, async ({
    browser,
    baseURL,
  }) => {
    test.skip(!auth.oauth.includes('google'), 'auth.oauth 未包含 google')
    const target = '/accept-invitation?id=01900000-0000-7000-8000-000000000001'
    const { page, html, problems, close } = await openLogin(browser, baseURL, {
      locale,
      search: `?error=ACCESS_DENIED&redirect=${encodeURIComponent(target)}`,
    })
    const denied = message('auth_error_access_denied', locale)
    if (prerendered(localePath(locale, '/login'))) expect(html).not.toContain(denied)
    await expect(page.getByRole('alert')).toHaveText(denied)
    let callback = ''
    await page.route('**/api/auth/sign-in/social', async (route) => {
      callback = route.request().postDataJSON().callbackURL
      await route.fulfill({ json: { url: '/login?error=ACCESS_DENIED' } })
    })
    await page.getByRole('button', { name: message('auth_continue_with_google', locale) }).click()
    await expect.poll(() => callback).toBe(target)
    expect(problems).toEqual([])
    await close()
  })
}

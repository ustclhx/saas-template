import { randomUUID } from 'node:crypto'
import { type Browser, expect, type Page, test } from '@playwright/test'
import { adminMessage, fixtureDb, register, simulateClientIp } from './fixtures.ts'
import { stubTurnstile } from './turnstile.ts'

// 后台语言与站点前台语言脱钩（admin-charts-console 3.3）：后台按后台语言切换 → 浏览器语言 → 英文，
// 固定中英文，不论站点开不开多语言；切换只写后台 Cookie，不改账号语言。

const overview = (page: Page, locale: 'en' | 'zh') =>
  page.getByRole('heading', { name: adminMessage('admin_overview', locale), exact: true })

/** 用指定浏览器语言注册一个管理员并停在 /admin */
async function adminIn(browser: Browser, locale: string) {
  const context = await browser.newContext({ locale })
  const page = await context.newPage()
  const email = `admin-locale-${randomUUID()}@example.com`
  await simulateClientIp(page)
  await stubTurnstile(page)
  await register(page, email)
  const sql = fixtureDb()
  try {
    await sql`update "user" set role='admin' where email=${email}`
  } finally {
    await sql.end()
  }
  return { context, page, email }
}

test('中文浏览器打开后台为中文；切到英文刷新后保持，账号语言不变', async ({ browser }) => {
  test.slow()
  const { context, page, email } = await adminIn(browser, 'zh-CN')
  try {
    const sql = fixtureDb()
    const [before] = await sql`select locale from "user" where email=${email}`
    const response = await page.goto('/admin')
    await expect(overview(page, 'zh')).toBeVisible()
    // 后台页面响应不进共享缓存，并按 Cookie 与浏览器语言区分
    expect(response?.headers()['cache-control']).toBe('private, no-store')
    expect(response?.headers().vary).toMatch(/Accept-Language/i)
    await expect(page.locator('html')).toHaveAttribute('lang', 'zh')
    // 与站点同名的键（theme_light）取后台文案
    await expect(
      page.getByRole('button', { name: adminMessage('theme_light', 'zh'), exact: true }),
    ).toBeVisible()

    const trigger = page.getByRole('button', {
      name: adminMessage('admin_language', 'zh'),
      exact: true,
    })
    await expect(trigger).toBeEnabled({ timeout: 30_000 })
    await trigger.click()
    await page.getByRole('menuitem', { name: 'English', exact: true }).click()
    await expect(overview(page, 'en')).toBeVisible()
    await page.reload()
    await expect(overview(page, 'en')).toBeVisible()
    await expect(page.locator('html')).toHaveAttribute('lang', 'en')
    await expect(
      page.getByRole('button', { name: adminMessage('theme_light'), exact: true }),
    ).toBeVisible()

    const [after] = await sql`select locale from "user" where email=${email}`
    await sql.end()
    expect(after?.locale).toBe(before?.locale)
  } finally {
    await context.close()
  }
})

test('繁体中文浏览器打开后台为中文，英文浏览器为英文', async ({ browser }) => {
  test.slow()
  for (const [locale, expected] of [
    ['zh-TW', 'zh'],
    ['en-GB', 'en'],
  ] as const) {
    const { context, page } = await adminIn(browser, locale)
    try {
      await page.goto('/admin')
      await expect(overview(page, expected)).toBeVisible()
    } finally {
      await context.close()
    }
  }
})

/** 服务端直接输出的 `<html lang>`（不等脚本执行） */
async function initialLang(page: Page, acceptLanguage: string) {
  const response = await page.request.get('/admin', {
    headers: { 'accept-language': acceptLanguage },
  })
  expect(response.status()).toBe(200)
  return /<html\b[^>]*\blang="([^"]+)"/.exec(await response.text())?.[1]
}

test('首次打开后台不写后台语言 Cookie，换浏览器语言后跟着变；权重为 0 的语言不算', async ({
  browser,
}) => {
  test.slow()
  const { context, page } = await adminIn(browser, 'zh-TW')
  try {
    await page.goto('/admin')
    await expect(overview(page, 'zh')).toBeVisible()
    await expect(
      page.getByRole('button', { name: adminMessage('admin_language', 'zh'), exact: true }),
    ).toBeEnabled({ timeout: 30_000 })
    // 只有管理员主动选择才写 Cookie：水合后也没有
    expect((await context.cookies()).map(({ name }) => name)).not.toContain('admin_locale')
    // 服务端首屏按后台语言输出 lang；换成英文浏览器即为英文
    expect(await initialLang(page, 'zh-TW')).toBe('zh')
    expect(await initialLang(page, 'en-US,en;q=0.9')).toBe('en')
    // 「zh;q=0」表示不要中文
    expect(await initialLang(page, 'ja,zh;q=0')).toBe('en')
  } finally {
    await context.close()
  }
})

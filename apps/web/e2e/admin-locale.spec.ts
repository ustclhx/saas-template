import { randomUUID } from 'node:crypto'
import { type Browser, expect, type Page, test } from '@playwright/test'
import { fixtureDb, message, register, simulateClientIp } from './fixtures.ts'
import { stubTurnstile } from './turnstile.ts'

// 后台语言与站点前台语言脱钩（admin-charts-console 3.3）：后台按后台语言切换 → 浏览器语言 → 英文，
// 固定中英文，不论站点开不开多语言；切换只写后台 Cookie，不改账号语言。

const overview = (page: Page, locale: 'en' | 'zh') =>
  page.getByRole('heading', { name: message('admin_overview', locale), exact: true })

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

    const trigger = page.getByRole('button', { name: message('admin_language', 'zh'), exact: true })
    await expect(trigger).toBeEnabled({ timeout: 30_000 })
    await trigger.click()
    await page.getByRole('menuitem', { name: 'English', exact: true }).click()
    await expect(overview(page, 'en')).toBeVisible()
    await page.reload()
    await expect(overview(page, 'en')).toBeVisible()
    await expect(page.locator('html')).toHaveAttribute('lang', 'en')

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

import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { type Browser, expect, type Page, test } from '@playwright/test'
import templateConfig from '../../../template.config.ts'
import { adminMessage, fixtureDb, hydrated, register, simulateClientIp } from './fixtures.ts'
import { stubTurnstile } from './turnstile.ts'

// admin-charts-console 任务 5.1–5.3：侧栏 8 个栏目、同栏目页面顶部的页内标签、旧地址照常打开并高亮所在栏目与标签，
// 手机上导航收进抽屉（点链接后关闭，焦点回到菜单按钮）。设 EVIDENCE_DIR 时写入浅深色、1440 与 390、中英文截图。

const evidenceDir = resolve(
  process.env.EVIDENCE_DIR ??
    fileURLToPath(new URL('../../../test-results/evidence', import.meta.url)),
  'admin-charts-console',
  'batch5-nav',
)

type Locale = 'en' | 'zh'
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
/** 链接的可读名称可能带待处理数量（徽标），按开头匹配 */
const startsWith = (text: string) => new RegExp(`^${escapeRegExp(text)}(?:\\s*\\d+)?$`)

const sectionNav = (page: Page, locale: Locale = 'en') =>
  page.getByRole('navigation', { name: adminMessage('admin_admin_sections', locale), exact: true })
const tabNav = (page: Page, sectionKey: string, locale: Locale = 'en') =>
  page.getByRole('navigation', {
    name: adminMessage('admin_nav_tabs', locale).replace(
      '{section}',
      adminMessage(sectionKey, locale),
    ),
    exact: true,
  })
const menuButton = (page: Page, locale: Locale = 'en') =>
  page.getByRole('button', { name: adminMessage('admin_nav_open', locale), exact: true })

const plugins = templateConfig.plugins as Record<string, unknown>
const studio = Boolean(plugins.studio)
const adminMcp = Boolean(plugins['admin-mcp'])

/** 侧栏栏目（文案键），顺序同设计稿；按模板与插件开关去掉不存在的 */
const SECTIONS = [
  'admin_nav_overview',
  'admin_nav_users',
  ...(templateConfig.billing.enabled ? ['admin_nav_orders'] : []),
  ...(studio ? ['studio_admin_nav'] : []),
  ...(templateConfig.billing.enabled ? ['admin_nav_models'] : []),
  'admin_nav_settings',
  'admin_nav_audit',
  'admin_nav_developer',
]

/** 旧地址 → 所在栏目与页内标签（只有一个页面的栏目不显示标签条） */
const OLD_ADDRESSES: { path: string; section: string; tab?: string }[] = [
  { path: '/admin', section: 'admin_nav_overview' },
  // 带查询参数（概况的时间范围、列表翻页）时高亮不变
  { path: '/admin?range=7', section: 'admin_nav_overview' },
  { path: '/admin/metrics', section: 'admin_nav_overview' },
  { path: '/admin/users', section: 'admin_nav_users', tab: 'admin_users' },
  { path: '/admin/workspaces', section: 'admin_nav_users', tab: 'admin_nav_tab_workspaces' },
  ...(templateConfig.credits.enabled
    ? [{ path: '/admin/credits', section: 'admin_nav_users', tab: 'admin_nav_tab_credits' }]
    : []),
  ...(templateConfig.billing.enabled
    ? [
        { path: '/admin/billing', section: 'admin_nav_orders', tab: 'admin_nav_tab_payments' },
        {
          path: '/admin/billing/purchases',
          section: 'admin_nav_orders',
          tab: 'admin_one_time_purchases',
        },
        {
          path: '/admin/billing/subscriptions',
          section: 'admin_nav_orders',
          tab: 'admin_subscriptions',
        },
        {
          path: '/admin/billing/refunds',
          section: 'admin_nav_orders',
          tab: 'admin_refund_reviews',
        },
        { path: '/admin/models', section: 'admin_nav_models', tab: 'admin_models' },
        { path: '/admin/models/new', section: 'admin_nav_models', tab: 'admin_models' },
        { path: '/admin/billing/plans', section: 'admin_nav_models', tab: 'admin_nav_tab_plans' },
        { path: '/admin/feedback', section: 'admin_nav_models', tab: 'admin_feedback_nav' },
        {
          path: '/admin/billing/webhooks',
          section: 'admin_nav_developer',
          tab: 'admin_webhook_events',
        },
      ]
    : []),
  ...(studio ? [{ path: '/admin/studio', section: 'studio_admin_nav' }] : []),
  { path: '/admin/settings', section: 'admin_nav_settings' },
  { path: '/admin/audit', section: 'admin_nav_audit' },
  ...(adminMcp
    ? [
        { path: '/admin/api-tokens', section: 'admin_nav_developer', tab: 'admin_mcp_title' },
        { path: '/admin/confirmations', section: 'admin_nav_developer', tab: 'admin_confirm_nav' },
      ]
    : []),
]

async function adminPage(
  browser: Browser,
  locale: string,
  viewport: { width: number; height: number },
) {
  const context = await browser.newContext({ locale, viewport })
  const page = await context.newPage()
  const email = `admin-nav-${randomUUID()}@example.com`
  await simulateClientIp(page)
  await stubTurnstile(page)
  await register(page, email)
  const sql = fixtureDb()
  try {
    await sql`update "user" set role='admin' where email=${email}`
  } finally {
    await sql.end()
  }
  return { context, page }
}

async function shoot(page: Page, name: string) {
  if (!process.env.EVIDENCE_DIR) return
  mkdirSync(evidenceDir, { recursive: true })
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme })
    await page.waitForTimeout(400)
    await page.screenshot({ path: resolve(evidenceDir, `${name}-${scheme}.png`) })
  }
  await page.emulateMedia({ colorScheme: 'light' })
}

test('桌面侧栏 8 个栏目；每个旧地址照常打开，所在栏目与页内标签高亮', async ({ browser }) => {
  test.setTimeout(240_000)
  const { context, page } = await adminPage(browser, 'en-US', { width: 1440, height: 900 })
  try {
    await page.goto('/admin')
    await hydrated(page)
    const links = sectionNav(page).getByRole('link')
    await expect(links).toHaveCount(SECTIONS.length)
    for (const [index, key] of SECTIONS.entries())
      await expect(links.nth(index)).toHaveAccessibleName(startsWith(adminMessage(key)))
    // 手机菜单按钮在桌面上不显示
    await expect(menuButton(page)).toBeHidden()

    for (const { path, section, tab } of OLD_ADDRESSES) {
      const response = await page.goto(path)
      expect(response?.status(), path).toBe(200)
      await expect(
        sectionNav(page).getByRole('link', { name: startsWith(adminMessage(section)) }),
        path,
      ).toHaveAttribute('aria-current', 'page')
      await expect(sectionNav(page).locator('[aria-current="page"]'), path).toHaveCount(1)
      if (tab)
        await expect(
          tabNav(page, section).getByRole('link', { name: startsWith(adminMessage(tab)) }),
          path,
        ).toHaveAttribute('aria-current', 'page')
    }

    // 点侧栏栏目进入它的第一个标签，再用页内标签切换（客户端导航）
    await page.goto('/admin')
    await hydrated(page)
    await sectionNav(page)
      .getByRole('link', { name: startsWith(adminMessage('admin_nav_users')) })
      .click()
    await expect(page).toHaveURL(/\/admin\/users(?:\?|$)/)
    await tabNav(page, 'admin_nav_users')
      .getByRole('link', { name: startsWith(adminMessage('admin_nav_tab_workspaces')) })
      .click()
    await expect(page).toHaveURL(/\/admin\/workspaces(?:\?|$)/)
    await expect(
      sectionNav(page).getByRole('link', { name: startsWith(adminMessage('admin_nav_users')) }),
    ).toHaveAttribute('aria-current', 'page')
    await shoot(page, 'desktop-1440-en-workspaces')
  } finally {
    await context.close()
  }
})

for (const locale of ['en', 'zh'] as const) {
  test(`手机 390 宽（${locale}）：首屏没有整块导航，抽屉开合后焦点回到菜单按钮`, async ({
    browser,
  }) => {
    test.slow()
    const { context, page } = await adminPage(browser, locale === 'zh' ? 'zh-CN' : 'en-US', {
      width: 390,
      height: 844,
    })
    try {
      await page.goto('/admin')
      await hydrated(page)
      await expect(
        page.getByRole('heading', { name: adminMessage('admin_overview', locale), exact: true }),
      ).toBeInViewport()
      await expect(sectionNav(page, locale)).toHaveCount(0)
      await shoot(page, `mobile-390-${locale}-overview`)

      const button = menuButton(page, locale)
      // 页面先往下滚一点：顶栏吸顶，菜单按钮仍与抽屉的关闭按钮同位置
      await page.evaluate(() => window.scrollTo(0, 16))
      await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0)
      // 抽屉打开后页面其余部分对读屏隐藏，按角色找不到菜单按钮，先记下它的位置
      const open = await button.boundingBox()
      expect(open?.y ?? -1).toBeGreaterThanOrEqual(0)
      await button.click()
      const drawer = page.getByRole('dialog', { name: adminMessage('admin_admin', locale) })
      await expect(drawer).toBeVisible()
      await expect(sectionNav(page, locale).getByRole('link')).toHaveCount(SECTIONS.length)
      await expect(
        drawer.getByRole('button', { name: adminMessage('admin_language', locale), exact: true }),
      ).toBeVisible()
      // 关闭按钮与菜单按钮同一位置、同样大小（可点范围不小于 44×44）
      const closeButton = drawer.getByRole('button', {
        name: adminMessage('admin_nav_close', locale),
        exact: true,
      })
      expect(open).toBeTruthy()
      // 抽屉滑入动画结束后再比位置
      await expect
        .poll(async () => {
          const close = await closeButton.boundingBox()
          return close && open
            ? Math.max(Math.abs(close.x - open.x), Math.abs(close.y - open.y))
            : Number.POSITIVE_INFINITY
        })
        .toBeLessThanOrEqual(1)
      const close = await closeButton.boundingBox()
      expect(
        Math.min(open?.width ?? 0, open?.height ?? 0, close?.width ?? 0, close?.height ?? 0),
      ).toBeGreaterThanOrEqual(44)
      await shoot(page, `mobile-390-${locale}-drawer`)

      await sectionNav(page, locale)
        .getByRole('link', { name: startsWith(adminMessage('admin_nav_settings', locale)) })
        .click()
      await expect(page).toHaveURL(/\/admin\/settings$/)
      await expect(drawer).toBeHidden()
      await expect(button).toBeFocused()

      // Esc 关闭同样还焦点
      await button.click()
      await expect(drawer).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(drawer).toBeHidden()
      await expect(button).toBeFocused()

      // 直接打开靠后的标签（退款审核旧地址）：选中的标签完整可见，不在右缘渐隐区里
      if (templateConfig.billing.enabled) {
        await page.goto('/admin/billing/refunds')
        await hydrated(page)
        const strip = tabNav(page, 'admin_nav_orders', locale)
        const selected = strip.getByRole('link', {
          name: startsWith(adminMessage('admin_refund_reviews', locale)),
        })
        await expect(selected).toHaveAttribute('aria-current', 'page')
        await expect
          .poll(async () => {
            const [box, tab, masked] = await Promise.all([
              strip.boundingBox(),
              selected.boundingBox(),
              strip.evaluate((el) => el.className.includes('mask-r-from')),
            ])
            if (!box || !tab) return false
            const right = box.x + box.width * (masked ? 0.85 : 1)
            return tab.x >= box.x - 1 && tab.x + tab.width <= right + 1
          })
          .toBe(true)
        await shoot(page, `mobile-390-${locale}-refunds-tabs`)
      }

      // 页内标签在手机上只占一行，放不下时横向滑动
      if (templateConfig.billing.enabled) {
        await page.goto('/admin/billing')
        await hydrated(page)
        const tabs = tabNav(page, 'admin_nav_orders', locale).getByRole('link')
        await expect(tabs).toHaveCount(4)
        const tops = await tabs.evaluateAll((links) =>
          links.map((link) => Math.round(link.getBoundingClientRect().top)),
        )
        expect(new Set(tops).size).toBe(1)
        await shoot(page, `mobile-390-${locale}-orders-tabs`)
        // 放不下时右边缘渐隐，滑到头去掉
        const strip = tabNav(page, 'admin_nav_orders', locale)
        const overflows = await strip.evaluate((el) => el.scrollWidth > el.clientWidth + 1)
        if (overflows) {
          await expect(strip).toHaveClass(/mask-r-from/)
          await strip.evaluate((el) => el.scrollTo({ left: el.scrollWidth }))
          await expect(strip).not.toHaveClass(/mask-r-from/)
          await shoot(page, `mobile-390-${locale}-orders-tabs-end`)
        }
      }
    } finally {
      await context.close()
    }
  })
}

test('桌面中文截图（概况与带页内标签的栏目）', async ({ browser }) => {
  test.skip(!process.env.EVIDENCE_DIR, '只在采集证据时运行')
  test.slow()
  const { context, page } = await adminPage(browser, 'zh-CN', { width: 1440, height: 900 })
  try {
    await page.goto('/admin')
    await hydrated(page)
    await shoot(page, 'desktop-1440-zh-overview')
    if (templateConfig.billing.enabled) {
      await page.goto('/admin/billing/refunds')
      await hydrated(page)
      await shoot(page, 'desktop-1440-zh-refunds')
    }
    await page.goto('/admin/users')
    await hydrated(page)
    await shoot(page, 'desktop-1440-zh-users')
    // 侧栏底部：后台语言、深浅色、返回应用与退出
    const box = await page.getByRole('complementary').boundingBox()
    if (box) {
      mkdirSync(evidenceDir, { recursive: true })
      for (const scheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme: scheme })
        await page.waitForTimeout(400)
        await page.screenshot({
          path: resolve(evidenceDir, `desktop-1440-zh-sidebar-bottom-${scheme}.png`),
          clip: { x: box.x, y: box.y + box.height - 240, width: box.width, height: 240 },
        })
      }
    }
  } finally {
    await context.close()
  }
})

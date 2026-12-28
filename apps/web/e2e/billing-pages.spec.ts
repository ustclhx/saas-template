import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { capture, grant, hold } from '@saas/credits'
import { createDb } from '@saas/db'
import { readLocalEnv } from '@saas/db/worktree-env'
import templateConfig from '../../../template.config.ts'
import { isPricingPrerendered } from '../src/features/marketing/prerender.ts'
import {
  expectPageTitle,
  fixtureDb,
  hydrated,
  message,
  register,
  simulateClientIp,
} from './fixtures.ts'
import { pricingArea } from './pricing-catalog.ts'
import { stubTurnstile } from './turnstile.ts'

test('public pricing describes unavailable payments without a checkout success', async ({
  page,
}) => {
  test.skip(!templateConfig.billing.enabled, '关闭计费的项目没有定价页')
  await page.goto('/pricing')
  // 套餐由页面脚本读取：开发服务器首次编译可能要几十秒，先等脚本就绪
  await hydrated(page)
  // 首屏标题随套餐分组变化（订阅与积分包 / 只有订阅 / 只有积分包），只断言 h1 存在
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
  await expect(page.getByRole('heading', { name: message('pricing_page_faq_title') })).toBeVisible()
  // 本地离线 suite 不配置支付密钥：有套餐时给出不可用说明，没有套餐时显示空状态
  await expect(
    page
      .getByText(message('pricing_page_payments_unavailable'), { exact: false })
      .or(page.getByRole('heading', { name: message('pricing_page_empty_title') })),
    // 冷缓存时要等后台刷新后重读
  ).toBeVisible({ timeout: 20_000 })
  await expect(page.getByRole('button', { name: /checkout|pay now/i })).toHaveCount(0)
})

test('public pricing renders before hydration', async ({ browser, baseURL }) => {
  test.skip(!templateConfig.billing.enabled, '关闭计费的项目没有定价页')
  const context = await browser.newContext({
    ...(baseURL ? { baseURL } : {}),
    javaScriptEnabled: false,
  })
  const page = await context.newPage()
  try {
    await page.goto('/pricing')
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
    const jsonLd = await page.locator('script[type="application/ld+json"]').allTextContents()
    // 只有加载态时不含金额与套餐报价，并说明为什么没有价格（预渲染产物另由 scripts/check-pricing-html.mjs 检查）；
    // 保持动态的项目，服务端读到正式目录时金额随 HTML 返回
    const loading = (await pricingArea(page, 'loading').count()) > 0
    if (isPricingPrerendered(templateConfig)) expect(loading).toBe(true)
    if (loading) {
      // getByText 不匹配 noscript 里的文字
      const noscript = page.locator('noscript p')
      await expect(noscript).toBeVisible()
      await expect(noscript).toHaveText(message('pricing_page_noscript'))
      await expect(page.getByText(/\p{Sc}\s*\d/u)).toHaveCount(0)
      expect(jsonLd.join('')).not.toContain('"Offer"')
    } else await expect(pricingArea(page, 'ready')).toBeVisible()
    const language = page.getByRole('button', { name: 'Language', exact: true })
    await expect(language).toHaveText('English')
    await expect(language).toBeDisabled()
  } finally {
    await context.close()
  }
})

test('billing and usage require a fresh authenticated workspace session', async ({ page }) => {
  await page.goto('/app/no-session/billing')
  await expect(page).toHaveURL(/\/login/)
  await page.goto('/app/no-session/usage')
  await expect(page).toHaveURL(/\/login/)
})

test('PayPal return offers capture only for an uncanceled order', async ({ page }) => {
  test.skip(!templateConfig.billing.enabled, '关闭计费的项目没有付款返回页')
  await simulateClientIp(page)
  await stubTurnstile(page)
  await register(page, `billing-return-${randomUUID()}@example.com`)
  const workspacePath = new URL(page.url()).pathname.replace(/\/$/, '')
  const confirmPayment = page.getByRole('button', { name: 'Confirm payment', exact: true })
  for (const { name, query, canConfirm } of [
    {
      name: 'subscription',
      query: 'provider=paypal&subscription_id=I-SUBSCRIPTION&ba_token=BA-TOKEN&token=8F-TOKEN',
      canConfirm: false,
    },
    { name: 'order', query: 'provider=paypal&token=ORDER-TOKEN', canConfirm: true },
    {
      name: 'canceled order',
      query: 'provider=paypal&token=ORDER-TOKEN&canceled=true',
      canConfirm: false,
    },
  ]) {
    await test.step(name, async () => {
      await page.goto(`${workspacePath}/billing-return?${query}`)
      // 「确认付款」在水合后才可用
      await hydrated(page)
      // 侧边栏布局下本页没有导航项，标题经 AppShellBar 进入顶部条 h1
      await expectPageTitle(page, message('billing_return_title'))
      if (canConfirm) await expect(confirmPayment).toBeEnabled()
      else await expect(confirmPayment).toHaveCount(0)
    })
  }
})

test('ordinary members see their own ledger without workspace credits or billing history', async ({
  page,
}) => {
  const sql = fixtureDb()
  const email = `billing-member-${randomUUID()}@example.com`
  const workspaceId = randomUUID()
  const usageRef = randomUUID()
  const slug = `billing-${workspaceId}`
  try {
    await simulateClientIp(page)
    await stubTurnstile(page)
    await register(page, email)
    const [account] = await sql`select id from "user" where email=${email}`
    if (!account) throw new Error('Missing registered fixture')
    await sql`insert into organization (id,name,slug) values (${workspaceId},'Billing privacy fixture',${slug})`
    await sql`insert into member (id,organization_id,user_id,role) values (${randomUUID()},${workspaceId},${account.id},'member')`
    const url = readLocalEnv('DATABASE_URL')
    if (!url) throw new Error('Missing isolated worktree database')
    const db = createDb({ connectionString: url })
    try {
      await grant(db, {
        workspaceId,
        source: 'admin',
        sourceRef: `workspace-private-reference:${workspaceId}`,
        amount: 100,
      })
      const reservation = await hold(db, {
        workspaceId,
        userId: String(account.id),
        amount: 2,
        refType: 'ai_message',
        refId: usageRef,
      })
      await capture(db, { workspaceId, holdId: reservation.id, actualAmount: 2 })
    } finally {
      await db.$client.end()
    }
    await page.goto(`/app/${slug}/usage`)
    await expect(page.getByText(message('usage_page_own_activity'))).toBeVisible()
    // 成员只看到自己的流水：可见表格里只有用途译文与扣减额，不显示原始用途代码；
    // 内嵌数据按设计带用途代码（detail），只断言原始引用编号与团队流水都不在整页里
    const ledger = page.getByRole('table')
    const own = ledger.getByRole('row').filter({ hasText: message('usage_page_ref_ai_message') })
    await expect(own).toHaveCount(1)
    await expect(own.getByRole('cell', { name: '-2', exact: true })).toBeVisible()
    await expect(ledger.getByText('ai_message')).toHaveCount(0)
    const memberHtml = await page.content()
    expect(memberHtml).not.toContain(usageRef)
    expect(memberHtml).not.toContain('workspace-private-reference')
    await expect(page.getByRole('heading', { name: 'Credit batches' })).toHaveCount(0)
    // 关闭计费的项目没有账单页
    if (!templateConfig.billing.enabled) return
    await page.goto(`/app/${slug}/billing`)
    await expect(page.getByRole('heading', { name: 'Billing', exact: true })).toBeVisible()
    await expect(page.getByRole('heading', { name: 'Payment history' })).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Continue to checkout' })).toHaveCount(0)
  } finally {
    await sql.end()
  }
})

test('用量页两张表在 390px 下于盒内横向滚动，页面本身不横向滚动', async ({ page }) => {
  const sql = fixtureDb()
  try {
    await simulateClientIp(page)
    await stubTurnstile(page)
    await register(page, `usage-overflow-${randomUUID()}@example.com`)
    const slug = new URL(page.url()).pathname.split('/')[2] ?? ''
    const [workspace] = await sql`select id from organization where slug=${slug}`
    if (!workspace) throw new Error('Missing registered workspace')
    const [account] = await sql`select user_id from member where organization_id=${workspace.id}`
    if (!account) throw new Error('Missing workspace owner')
    const url = readLocalEnv('DATABASE_URL')
    if (!url) throw new Error('Missing isolated worktree database')
    const db = createDb({ connectionString: url })
    let batchId = ''
    const usageRef = randomUUID()
    try {
      // 带 UUID 引用与批次 ID 的流水（页面只显示说明，不显示这两个编号）
      const batch = await grant(db, {
        workspaceId: String(workspace.id),
        source: 'admin',
        sourceRef: `usage-overflow:${randomUUID()}`,
        amount: 100,
        expiresAt: new Date(Date.UTC(2030, 0, 1)),
      })
      batchId = batch.id
      const reservation = await hold(db, {
        workspaceId: String(workspace.id),
        userId: String(account.user_id),
        amount: 2,
        refType: 'ai_message',
        refId: usageRef,
      })
      await capture(db, {
        workspaceId: String(workspace.id),
        holdId: reservation.id,
        actualAmount: 2,
      })
    } finally {
      await db.$client.end()
    }
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto(`/app/${slug}/usage`)
    // 标题层级不跳级：页面 h1 之下两个分节标题是 h2
    await expect(page.getByRole('heading', { level: 2, name: 'Credit batches' })).toBeVisible()
    await expect(
      page.getByRole('heading', { level: 2, name: message('usage_page_ledger') }),
    ).toBeVisible()
    const levels = await page
      .locator('h1:visible, h2:visible, h3:visible, h4:visible, h5:visible, h6:visible')
      .evaluateAll((els) => els.map((el) => Number(el.tagName.slice(1))))
    expect(levels[0]).toBe(1)
    for (const [i, level] of levels.entries())
      if (i > 0) expect(level).toBeLessThanOrEqual((levels[i - 1] ?? 0) + 1)
    const tables = page.getByRole('table')
    await expect(tables).toHaveCount(2)
    const boxes = await tables.evaluateAll((els) =>
      els.map((el) => {
        const parent = el.parentElement as HTMLElement
        return {
          overflowX: getComputedStyle(parent).overflowX,
          scrollWidth: parent.scrollWidth,
          clientWidth: parent.clientWidth,
        }
      }),
    )
    // 两张表的外层都是横向滚动盒；流水表比盒子宽，溢出留在盒内
    expect(boxes.map((box) => box.overflowX)).toEqual(['auto', 'auto'])
    const ledger = boxes[1]
    expect(ledger?.scrollWidth).toBeGreaterThan(ledger?.clientWidth ?? Number.POSITIVE_INFINITY)
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    )
    expect(overflow).toBeLessThanOrEqual(0)
    // 单元格有内边距（列文字不粘连），Credits 列右对齐，长引用编号不折行
    const ledgerTable = tables.nth(1)
    const credits = ledgerTable.getByRole('cell', { name: '-2', exact: true })
    await expect(credits).toHaveCSS('text-align', 'right')
    await expect(credits).toHaveCSS('padding-left', '12px')
    await expect(ledgerTable.getByRole('columnheader', { name: 'Credits' })).toHaveCSS(
      'text-align',
      'right',
    )
    // 说明列显示用途标签；页面与内嵌数据里没有原始引用和批次编号
    await expect(
      ledgerTable.getByRole('cell', { name: message('usage_page_ref_ai_message'), exact: true }),
    ).toBeVisible()
    const html = await page.content()
    expect(html).not.toContain(usageRef)
    expect(html).not.toContain(batchId)
    // 1280 侧边栏布局下流水表不再盒内横向滚动；顶部布局内容区更窄，仍在盒内滚动
    if (templateConfig.ui.appLayout === 'sidebar') {
      await page.setViewportSize({ width: 1280, height: 900 })
      await expect
        .poll(() =>
          ledgerTable.evaluate((el) => {
            const box = el.parentElement as HTMLElement
            return box.scrollWidth - box.clientWidth
          }),
        )
        .toBeLessThanOrEqual(0)
    }
  } finally {
    await sql.end()
  }
})

test('用量页枚举值、日期与空间标签页标题跟随账号语言', async ({ page }) => {
  // 断言模板自带的 en / zh 文案；衍生项目语言不同时跳过
  const locales: readonly string[] = templateConfig.i18n.locales
  test.skip(
    !templateConfig.i18n.enabled || !locales.includes('zh'),
    '需要启用多语言且包含 zh：用例断言的是模板自带的中英文文案',
  )
  const sql = fixtureDb()
  try {
    await simulateClientIp(page)
    await stubTurnstile(page)
    await register(page, `usage-i18n-${randomUUID()}@example.com`)
    const slug = new URL(page.url()).pathname.split('/')[2] ?? ''
    const [workspace] = await sql`select id from organization where slug=${slug}`
    if (!workspace) throw new Error('Missing registered workspace')
    const [account] = await sql`select user_id from member where organization_id=${workspace.id}`
    if (!account) throw new Error('Missing workspace owner')
    const url = readLocalEnv('DATABASE_URL')
    if (!url) throw new Error('Missing isolated worktree database')
    const db = createDb({ connectionString: url })
    try {
      await grant(db, {
        workspaceId: String(workspace.id),
        source: 'admin',
        sourceRef: `usage-i18n:${randomUUID()}`,
        amount: 100,
        expiresAt: new Date(Date.UTC(2030, 0, 1)),
      })
      const reservation = await hold(db, {
        workspaceId: String(workspace.id),
        userId: String(account.user_id),
        amount: 2,
        refType: 'ai_message',
        refId: randomUUID(),
      })
      await capture(db, {
        workspaceId: String(workspace.id),
        holdId: reservation.id,
        actualAmount: 2,
      })
    } finally {
      await db.$client.end()
    }
    const cases = [
      {
        locale: 'en',
        title: new RegExp(`${message('app_document_title', 'en').replace('{name}', '')}$`),
        batch: [message('usage_page_source_admin', 'en'), 'Active', 'Jan 1, 2030'],
        ledger: [message('usage_page_type_grant', 'en'), 'Usage'],
        // 日期按语言、固定 UTC，到分钟
        date: /^[A-Z][a-z]{2} \d{1,2}, \d{4}, \d{1,2}:\d{2}\s[AP]M$/,
      },
      {
        locale: 'zh',
        title: new RegExp(`${message('app_document_title', 'zh').replace('{name}', '')}$`),
        batch: ['管理员发放', '生效中', '2030年1月1日'],
        ledger: ['发放', '消耗'],
        date: /^\d{4}年\d{1,2}月\d{1,2}日 \d{2}:\d{2}$/,
      },
    ]
    for (const { locale, title, batch, ledger, date } of cases) {
      await test.step(locale, async () => {
        // 应用区按账号语言渲染（每次请求读会话中的 user.locale）
        await sql`update "user" set locale=${locale} where id=${account.user_id}`
        await page.goto(`/app/${slug}/usage`)
        await expect(page.locator('html')).toHaveAttribute('lang', locale)
        await expect(page).toHaveTitle(title)
        const [batches, ledgerTable] = [
          page.getByRole('table').nth(0),
          page.getByRole('table').nth(1),
        ]
        for (const text of batch)
          await expect(batches.getByRole('cell', { name: text, exact: true })).toBeVisible()
        for (const text of ledger)
          await expect(ledgerTable.getByRole('cell', { name: text, exact: true })).toBeVisible()
        const dates = await ledgerTable.locator('tbody tr td:first-child').allTextContents()
        expect(dates.length).toBeGreaterThan(0)
        for (const text of dates) expect(text).toMatch(date)
      })
    }
  } finally {
    await sql.end()
  }
})

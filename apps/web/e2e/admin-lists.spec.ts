import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { expect, type Page, test } from '@playwright/test'
import { grant } from '@saas/credits'
import { createDb } from '@saas/db'
import { readLocalEnv } from '@saas/db/worktree-env'
import {
  adminMessage,
  fixtureDb,
  grantStepUp,
  hydrated,
  register,
  simulateClientIp,
} from './fixtures.ts'
import { stubTurnstile } from './turnstile.ts'

/**
 * 后台列表与文字（admin-charts-console 任务 6.1–6.5）：付款人邮箱搜索、表头排序、导出下载、
 * 编号在每行的详情面板里；操作记录、付款、积分页不出现程序枚举值和 ISO 时间；手机宽度的列表不截列、
 * 详情面板能打开。
 */

/** 后台时间「MM-DD HH:mm」（跨年带年份） */
const ADMIN_TIME = /^(?:\d{4}-)?\d{2}-\d{2} \d{2}:\d{2}$/
/** 卡片等混排文字里的后台时间 */
const ADMIN_TIME_IN_TEXT = /(?:\d{4}-)?\d{2}-\d{2} \d{2}:\d{2}/
const ISO_TIME = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/
/** 这几个页面上可能出现的程序值，页面正文里一个也不能有 */
const RAW_ENUMS = [
  'one_time',
  'succeeded',
  'partially_refunded',
  'admin.export',
  'admin.mcp.call',
  'credits.adjust',
]

async function expectNoRawValues(page: Page, scope = page.locator('main')) {
  const text = await scope.innerText()
  for (const raw of RAW_ENUMS) expect(text, `页面出现了程序值 ${raw}`).not.toContain(raw)
  expect(text).not.toMatch(ISO_TIME)
}

async function adminWithPayments(page: Page) {
  const sql = fixtureDb()
  const email = `admin-lists-${randomUUID()}@example.com`
  const payerEmail = `payer-${randomUUID()}@example.com`
  const payerId = randomUUID()
  const payerWorkspace = randomUUID()
  const plan = randomUUID()
  const price = randomUUID()
  const amounts = [1500, 900, 2500]
  await simulateClientIp(page)
  await stubTurnstile(page)
  await register(page, email)
  const [account] = await sql`select id from "user" where email=${email}`
  const [workspace] =
    await sql`select organization_id as id from member where user_id=${account?.id} and role='owner' limit 1`
  if (!account || !workspace) throw new Error('Missing account fixture')
  await sql`update "user" set role='admin' where id=${account.id}`
  await grantStepUp(sql, account.id)
  await sql`insert into "user"(id,name,email) values(${payerId},'List payer',${payerEmail})`
  await sql`insert into organization(id,name,slug) values(${payerWorkspace},'List payer',${payerWorkspace})`
  await sql`insert into member(id,organization_id,user_id,role) values(${randomUUID()},${payerWorkspace},${payerId},'owner')`
  await sql`insert into plan(id,key,name,type,credits,features) values(${plan},${plan},'List fixture','credit_pack',100,'{"models":[],"maxConcurrentTasks":1,"maxSeats":1,"storageGb":1,"publicApi":false,"priorityQueue":false,"watermark":true}'::jsonb)`
  await sql`insert into plan_price(id,plan_id,provider,provider_price_id,amount,currency) values(${price},${plan},'stripe',${price},1500,'USD')`
  const payments: string[] = []
  for (const [index, amount] of amounts.entries()) {
    const purchase = randomUUID()
    const payment = randomUUID()
    payments.push(payment)
    await sql`insert into purchase(id,workspace_id,user_id,plan_id,plan_price_id,provider,provider_order_id,status,amount,currency,paid_at)
      values(${purchase},${payerWorkspace},${payerId},${plan},${price},'stripe',${purchase},'paid',${amount},'USD',now())`
    await sql`insert into payment(id,workspace_id,provider,provider_payment_id,purchase_id,kind,amount,currency,paid_at)
      values(${payment},${payerWorkspace},'stripe',${payment},${purchase},'one_time',${amount},'USD',${new Date(Date.now() - index * 60_000)})`
  }
  const cleanup = async () => {
    // 夹具套餐与价格停用即可（付款记录仍引用它们）
    await sql`update plan_price set active=false where id=${price}`
    await sql`update plan set active=false where id=${plan}`
    await sql.end()
  }
  return { sql, account, workspace, payerEmail, payerWorkspace, payments, amounts, cleanup }
}

test('付款列表按邮箱搜索、按金额排序并导出表格，操作记录显示人话与本地时间', async ({ page }) => {
  test.slow()
  const fixture = await adminWithPayments(page)
  try {
    await page.goto('/admin/billing')
    await hydrated(page)
    await page
      .getByLabel(adminMessage('admin_list_search'), { exact: true })
      .fill(fixture.payerEmail)
    await page.getByRole('button', { name: adminMessage('admin_apply'), exact: true }).click()
    await expect(page).toHaveURL(/[?&]q=/)
    const table = page.getByRole('table', { name: adminMessage('admin_payments') })
    const rows = table.locator('tbody tr')
    await expect(rows).toHaveCount(3)
    for (const row of await rows.all()) await expect(row).toContainText(fixture.payerEmail)
    // 付款时间一列是「月-日 时:分」
    const times = await table.locator('tbody tr td:nth-child(2)').allInnerTexts()
    for (const time of times) expect(time.trim()).toMatch(ADMIN_TIME)
    await expect(table).toContainText(adminMessage('admin_label_kind_one_time'))
    await expect(table).toContainText(adminMessage('admin_label_payment_succeeded'))
    await expectNoRawValues(page)

    // 点金额表头：先从大到小，再点从小到大
    const amountHeader = table.getByRole('button', { name: adminMessage('admin_payment_amount') })
    await amountHeader.click()
    await expect(page).toHaveURL(/sort=amount\.desc/)
    await expect(rows.first()).toContainText('$25.00')
    await expect(rows.last()).toContainText('$9.00')
    await amountHeader.click()
    await expect(page).toHaveURL(/sort=amount\.asc/)
    await expect(rows.first()).toContainText('$9.00')

    // 编号不在列表里，在这一行的详情面板里：本地付款编号与空间编号
    await expect(table).not.toContainText(fixture.payments[1] ?? '')
    await rows.first().getByRole('button', { name: fixture.payerEmail }).click()
    const panel = page.getByRole('dialog', { name: fixture.payerEmail })
    await expect(panel).toContainText(
      `${adminMessage('admin_list_record_id')}${fixture.payments[1]}`,
    )
    await expect(panel).toContainText(
      `${adminMessage('admin_list_workspace_id')}${fixture.payerWorkspace}`,
    )
    await expect(panel).toContainText(adminMessage('admin_label_kind_one_time'))
    await page.keyboard.press('Escape')
    await expect(panel).toHaveCount(0)

    // 导出：按当前搜索与排序下载，带 BOM，写一条操作记录
    const downloading = page.waitForEvent('download')
    await page.getByRole('button', { name: adminMessage('admin_list_export'), exact: true }).click()
    const download = await downloading
    expect(download.suggestedFilename()).toMatch(/^orders-\d{4}-\d{2}-\d{2}\.csv$/)
    const content = await readFile((await download.path()) ?? '', 'utf8')
    expect(content.charCodeAt(0)).toBe(0xfeff)
    const lines = content.slice(1).trim().split('\r\n')
    expect(lines).toHaveLength(4)
    expect(lines[1]).toContain(fixture.payerEmail)
    expect(lines[1]).toContain('$9.00')
    expect(lines[1]).toContain(adminMessage('admin_label_kind_one_time'))
    const [audit] = await fixture.sql`
      select meta from audit_log where actor_user_id=${fixture.account.id} and action='admin.export' order by created_at desc limit 1`
    expect(audit?.meta).toMatchObject({ rows: 3, truncated: false })

    await page.goto(`/admin/audit?actor=${fixture.account.id}`)
    const log = page.getByRole('table', { name: adminMessage('admin_audit_log') })
    await expect(log).toContainText(adminMessage('admin_label_action_admin_export'))
    const auditTimes = await log.locator('tbody tr td:first-child').allInnerTexts()
    expect(auditTimes.length).toBeGreaterThan(0)
    for (const time of auditTimes) expect(time.trim()).toMatch(ADMIN_TIME)
    await expectNoRawValues(page)

    // 积分页：来源与状态是文字徽标
    const url = readLocalEnv('DATABASE_URL')
    if (!url) throw new Error('Missing isolated worktree database')
    const db = createDb({ connectionString: url })
    try {
      await grant(db, {
        workspaceId: fixture.payerWorkspace,
        source: 'purchase',
        sourceRef: fixture.payments[0] ?? '',
        paymentId: fixture.payments[0] ?? '',
        amount: 100,
      })
    } finally {
      await db.$client.end()
    }
    await page.goto(`/admin/credits?workspaceId=${fixture.payerWorkspace}`)
    const batches = page.getByRole('table')
    await expect(batches).toContainText(adminMessage('admin_label_credit_source_purchase'))
    await expect(batches).toContainText(adminMessage('admin_label_credit_batch_active'))
    await expectNoRawValues(page, batches)
    await expect(batches).not.toContainText(/\bpurchase\b/)
  } finally {
    await fixture.cleanup()
  }
})

test('手机宽度的后台列表是两行卡片、不横向滑动，可排序，整张卡片打开详情', async ({ page }) => {
  test.slow()
  await page.setViewportSize({ width: 390, height: 844 })
  const fixture = await adminWithPayments(page)
  try {
    // 用户：卡片是进入用户详情的链接，第二行是注册时间
    await page.goto(`/admin/users?q=${encodeURIComponent(fixture.payerEmail)}`)
    await hydrated(page)
    await expect(page.getByRole('table', { name: adminMessage('admin_users') })).toBeHidden()
    const users = page.getByRole('list', { name: adminMessage('admin_users') })
    const user = users.getByRole('link').first()
    await expect(user).toContainText(fixture.payerEmail)
    await expect(user).toContainText(ADMIN_TIME_IN_TEXT)
    await expect(
      page.getByRole('button', { name: adminMessage('admin_list_export'), exact: true }),
    ).toBeVisible()

    // 每个后台列表：表格换成卡片，整页不横向溢出
    const lists = [
      ['/admin/billing', 'admin_payments'],
      ['/admin/billing/purchases?status=all', 'admin_one_time_purchases'],
      ['/admin/billing/subscriptions', 'admin_subscriptions'],
      ['/admin/billing/refunds', 'admin_refund_requests'],
      ['/admin/billing/webhooks', 'admin_webhook_events'],
      ['/admin/audit', 'admin_audit_log'],
      [`/admin/credits?workspaceId=${fixture.payerWorkspace}`, 'admin_credit_batches'],
    ] as const
    for (const [path, label] of lists) {
      await page.goto(path)
      await hydrated(page)
      await expect(page.getByRole('list', { name: adminMessage(label) })).toBeVisible()
      await expect(page.getByRole('table', { name: adminMessage(label) })).toBeHidden()
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
        path,
      ).toBe(true)
    }

    // 付款：卡片上方选排序列与方向，与桌面表头同一个 sort 参数
    await page.goto(`/admin/billing?q=${encodeURIComponent(fixture.payerEmail)}`)
    await hydrated(page)
    const paymentCards = page
      .getByRole('list', { name: adminMessage('admin_payments') })
      .locator('li')
    await expect(paymentCards).toHaveCount(3)
    await page.getByRole('combobox', { name: adminMessage('admin_list_sort_by') }).click()
    await page.getByRole('option', { name: adminMessage('admin_payment_amount') }).click()
    await expect(page).toHaveURL(/sort=amount\.desc/)
    await expect(paymentCards.first()).toContainText('$25.00')
    await expect(paymentCards.last()).toContainText('$9.00')
    await page
      .getByRole('button', { name: adminMessage('admin_list_sort_descending'), exact: true })
      .click()
    await expect(page).toHaveURL(/sort=amount\.asc/)
    await expect(paymentCards.first()).toContainText('$9.00')

    // 付款：点整张卡片打开详情，编号在面板里，面板不超出屏幕
    const card = page
      .getByRole('list', { name: adminMessage('admin_payments') })
      .getByRole('button', { name: fixture.payerEmail })
      .first()
    // 卡片占满一行、不超出屏幕
    await card.scrollIntoViewIfNeeded()
    const cardBox = await card.boundingBox()
    expect(cardBox && cardBox.x >= 0 && cardBox.x + cardBox.width <= 390).toBe(true)
    await card.click()
    const panel = page.getByRole('dialog', { name: fixture.payerEmail })
    await expect(panel).toContainText(fixture.payerWorkspace)
    // 面板滑入有动画：等它停在屏幕内
    await expect
      .poll(async () => {
        const box = await panel.boundingBox()
        return Boolean(box && box.x >= 0 && box.x + box.width <= 390)
      })
      .toBe(true)
  } finally {
    await fixture.cleanup()
  }
})

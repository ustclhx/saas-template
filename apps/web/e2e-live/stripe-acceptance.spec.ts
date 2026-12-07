import { randomUUID } from 'node:crypto'
import { expect, type Page, test } from '@playwright/test'
import { message, register } from '../e2e/fixtures.ts'
import { chooseOption } from '../e2e/select.ts'
import { billingEvidence, expectReconciled, saveBillingEvidence } from './acceptance-evidence.ts'
import { liveDb } from './live-env.ts'
import {
  buyPackOnStripe,
  expectBillingReturn,
  messageStart,
  payOnStripeCheckout,
  priceOption,
  startStripeCheckout,
} from './stripe-checkout.ts'

const PRO_MONTHLY = priceOption('Pro', '$19.00', 'month')
const PRO_YEARLY = priceOption('Pro', '$190.00', 'year')
const TEAM_MONTHLY = priceOption('Team', '$49.00', 'month')
// 积分包按钮的无障碍名称为「Buy {套餐名}」
const CREDIT_PACK = messageStart('billing_page_buy_label', 'Credit pack\\b')
const WEBHOOK_WAIT = { timeout: 90_000, intervals: [2000] }

// 托管页面含联系方式及带 token 的 URL，验收仅保存白名单账务证据。
test.use({ trace: 'off', screenshot: 'off', video: 'off' })

async function newOwner(page: Page) {
  const email = `stripe-acceptance-${randomUUID()}@example.com`
  await register(page, email)
  const slug = new URL(page.url()).pathname.split('/')[2]
  if (!slug) throw new Error('Registered workspace slug is missing')
  return { email, slug }
}

async function pay(page: Page, owner: { email: string; slug: string }, price: RegExp) {
  if (price === CREDIT_PACK) await buyPackOnStripe(page, owner.slug, price)
  else await startStripeCheckout(page, owner.slug, price)
  await payOnStripeCheckout(page, owner.email)
  await expectBillingReturn(page, owner.slug)
}

async function settled(sql: ReturnType<typeof liveDb>, slug: string, amounts: number[]) {
  await expect
    .poll(async () => {
      const evidence = await billingEvidence(sql, slug)
      const payments = evidence.payments.filter((payment) => payment.status === 'succeeded')
      return {
        amounts: payments.map((payment) => payment.amount).sort((a, b) => a - b),
        grants: evidence.grants.filter((grant) => grant.payment_id !== null).length,
        pendingEvents: evidence.events.filter(
          (event) => !['processed', 'ignored'].includes(event.status),
        ).length,
      }
    }, WEBHOOK_WAIT)
    .toEqual({
      amounts: [...amounts].sort((a, b) => a - b),
      grants: amounts.length,
      pendingEvents: 0,
    })
  return billingEvidence(sql, slug)
}

test('Stripe 年付 Pro 首付只发放首月 1000 积分', async ({ page }) => {
  const owner = await newOwner(page)
  const sql = liveDb()
  try {
    const before = await billingEvidence(sql, owner.slug)
    await pay(page, owner, PRO_YEARLY)
    const evidence = await settled(sql, owner.slug, [19000])
    expect(evidence.payments).toHaveLength(1)
    expect(evidence.payments[0]).toMatchObject({ kind: 'initial', refunded_amount: 0 })
    expect(evidence.subscriptions).toHaveLength(1)
    expect(evidence.subscriptions[0]).toMatchObject({
      plan_key: 'pro',
      interval: 'year',
      status: 'active',
    })
    expect(evidence.grants.filter((grant) => grant.source === 'subscription')).toEqual([
      expect.objectContaining({
        amount: 1000,
        remaining: 1000,
        payment_id: evidence.payments[0]?.id,
      }),
    ])
    expect(evidence.balance.available - before.balance.available).toBe(1000)
    expectReconciled(evidence)
    await saveBillingEvidence('pro-yearly-initial', evidence)
  } finally {
    await sql.end()
  }
})

test('入账前连续两次买积分包：两个结账页都在付款前打开，两笔都入账，空间只有一个 Stripe 客户', async ({
  page,
  context,
}) => {
  const owner = await newOwner(page)
  const sql = liveDb()
  try {
    const before = await billingEvidence(sql, owner.slug)
    // 先打开第一个结账页，再在另一个标签页打开第二个：两笔都在第一笔入账前建好（修复前会建出两个客户）
    await buyPackOnStripe(page, owner.slug, CREDIT_PACK)
    const second = await context.newPage()
    await buyPackOnStripe(second, owner.slug, CREDIT_PACK)
    await payOnStripeCheckout(page, owner.email)
    await expectBillingReturn(page, owner.slug)
    await payOnStripeCheckout(second, owner.email)
    await expectBillingReturn(second, owner.slug)
    const paid = await settled(sql, owner.slug, [1000, 1000])
    expect(paid.purchases.map((purchase) => purchase.status)).toEqual(['paid', 'paid'])
    expect(paid.grants.filter((grant) => grant.source === 'purchase')).toHaveLength(2)
    expect(paid.balance.available - before.balance.available).toBe(2000)
    expectReconciled(paid)
    // 逐笔核对：每笔购买的结账完成通知各一条、用的是同一个 Stripe 客户；每笔付款各发 1000 积分
    const sessions = paid.purchases.map((purchase) => purchase.provider_order_id)
    expect(new Set(sessions).size).toBe(2)
    const customers: string[] = []
    for (const session of sessions) {
      const rows = await sql<{ customer: string | null }[]>`
        select payload->'data'->'object'->>'customer' as customer from webhook_event
        where provider = 'stripe' and type = 'checkout.session.completed'
          and payload->'data'->'object'->>'id' = ${session}`
      expect(rows, String(session)).toHaveLength(1)
      customers.push(String(rows[0]?.customer))
    }
    expect(customers[0]).toMatch(/^cus_/)
    expect(customers[1]).toBe(customers[0])
    for (const payment of paid.payments)
      expect(
        paid.grants.filter((grant) => grant.payment_id === payment.id).map((grant) => grant.amount),
      ).toEqual([1000])
    const [{ id: workspaceId } = { id: '' }] = await sql<{ id: string }[]>`
      select id from organization where slug = ${owner.slug}`
    const mapped = await sql<{ provider_customer_id: string | null }[]>`
      select provider_customer_id from billing_customer
      where workspace_id = ${workspaceId} and provider = 'stripe'`
    expect(mapped).toEqual([{ provider_customer_id: customers[0] }])
    await saveBillingEvidence('credit-pack-repeat-checkout', paid)
  } finally {
    await sql.end()
  }
})

test('Stripe 积分包入账与用户退款申请仅进入 pending', async ({ page }) => {
  const owner = await newOwner(page)
  const sql = liveDb()
  try {
    const before = await billingEvidence(sql, owner.slug)
    await pay(page, owner, CREDIT_PACK)
    const paid = await settled(sql, owner.slug, [1000])
    expect(paid.subscriptions).toHaveLength(0)
    expect(paid.purchases).toEqual([expect.objectContaining({ status: 'paid', amount: 1000 })])
    expect(paid.payments).toEqual([
      expect.objectContaining({ kind: 'one_time', refunded_amount: 0 }),
    ])
    expect(paid.grants.filter((grant) => grant.source === 'purchase')).toEqual([
      expect.objectContaining({ amount: 1000, remaining: 1000, payment_id: paid.payments[0]?.id }),
    ])
    expect(paid.balance.available - before.balance.available).toBe(1000)
    expectReconciled(paid)
    await saveBillingEvidence('credit-pack-paid', paid)

    await page.goto(`/app/${owner.slug}/billing`)
    // 退款输入在 SSR 已可操作；先等父页面的 ready 控件启用，避免水合覆盖输入。
    await expect(
      page.getByRole('combobox', { name: message('billing_page_payment_method'), exact: true }),
    ).toBeEnabled()
    const form = page.getByRole('form', { name: message('refund_section_title') })
    await chooseOption(
      form.getByRole('combobox', { name: message('refund_section_payment'), exact: true }),
      {
        value: String(paid.payments[0]?.id),
      },
    )
    await form
      .getByLabel(message('refund_section_reason'))
      .fill('Stripe staging acceptance refund request')
    await form.getByLabel(message('refund_section_contact_email')).fill(owner.email)
    await expect(form.getByRole('button', { name: message('refund_section_submit') })).toBeEnabled()
    await form.getByRole('button', { name: message('refund_section_submit') }).click()
    // 页面可能同时有每日领取等其他状态区域，按文字筛选
    await expect(
      page.getByRole('status').filter({ hasText: message('refund_section_submitted') }),
    ).toBeVisible()
    await expect
      .poll(async () => {
        const evidence = await billingEvidence(sql, owner.slug)
        return evidence.refunds.map((refund) => refund.status)
      }, WEBHOOK_WAIT)
      .toEqual(['pending'])
    const evidence = await billingEvidence(sql, owner.slug)
    expect(evidence.refunds[0]).toMatchObject({
      payment_id: paid.payments[0]?.id,
      approved_amount: null,
      provider_refund_id: null,
    })
    expect(evidence.payments).toEqual(paid.payments)
    expect(evidence.grants).toEqual(paid.grants)
    expect(evidence.ledger).toEqual(paid.ledger)
    expectReconciled(evidence)
    await saveBillingEvidence('credit-pack-refund-pending', evidence)
  } finally {
    await sql.end()
  }
})

test('Stripe 月付取消与恢复保留已付周期且不重复发积分', async ({ page }) => {
  const owner = await newOwner(page)
  const sql = liveDb()
  try {
    await pay(page, owner, PRO_MONTHLY)
    const paid = await settled(sql, owner.slug, [1900])
    expect(paid.subscriptions).toHaveLength(1)
    await page.goto(`/app/${owner.slug}/billing`)
    await page.getByRole('button', { name: message('billing_page_cancel'), exact: true }).click()
    await expect(
      page.getByRole('button', { name: message('billing_page_resume'), exact: true }),
    ).toBeEnabled({ timeout: 30_000 })
    const canceled = await billingEvidence(sql, owner.slug)
    expect(canceled.subscriptions[0]).toMatchObject({
      status: 'active',
      cancel_at_period_end: true,
      current_period_end: paid.subscriptions[0]?.current_period_end,
    })
    expect(canceled.grants).toEqual(paid.grants)
    await saveBillingEvidence('pro-monthly-canceled', canceled)
    await page.getByRole('button', { name: message('billing_page_resume'), exact: true }).click()
    await expect(
      page.getByRole('button', { name: message('billing_page_cancel'), exact: true }),
    ).toBeEnabled({ timeout: 30_000 })
    const evidence = await settled(sql, owner.slug, [1900])
    expect(evidence.subscriptions[0]).toMatchObject({
      status: 'active',
      cancel_at_period_end: false,
      current_period_end: paid.subscriptions[0]?.current_period_end,
    })
    expect(evidence.payments).toEqual(paid.payments)
    expect(evidence.grants).toEqual(paid.grants)
    expect(evidence.ledger).toEqual(paid.ledger)
    expectReconciled(evidence)
    await saveBillingEvidence('pro-monthly-resumed', evidence)
  } finally {
    await sql.end()
  }
})

test('Stripe 已配置 Customer Portal 可以打开并返回账单页', async ({ page }) => {
  const owner = await newOwner(page)
  const sql = liveDb()
  try {
    await pay(page, owner, PRO_MONTHLY)
    const paid = await settled(sql, owner.slug, [1900])
    await page.goto(`/app/${owner.slug}/billing`)
    await page.getByRole('button', { name: message('billing_page_portal'), exact: true }).click()
    await page.waitForURL(/^https:\/\/billing\.stripe\.com\//, { timeout: 60_000 })
    await page.getByRole('link', { name: /return to/i }).click()
    await expect(page).toHaveURL(new RegExp(`/app/${owner.slug}/billing$`))
    await expect(
      page.getByRole('button', { name: message('billing_page_portal'), exact: true }),
    ).toBeEnabled()
    const evidence = await billingEvidence(sql, owner.slug)
    expect(evidence.payments).toEqual(paid.payments)
    expect(evidence.grants).toEqual(paid.grants)
    expectReconciled(evidence)
    await saveBillingEvidence('portal-open-return', evidence)
  } finally {
    await sql.end()
  }
})

test('Stripe Pro 取消后购买 Team：重叠周期各自发积分且只有 Team 续费', async ({ page }) => {
  test.setTimeout(300_000)
  const owner = await newOwner(page)
  const sql = liveDb()
  try {
    const before = await billingEvidence(sql, owner.slug)
    await pay(page, owner, PRO_MONTHLY)
    const pro = await settled(sql, owner.slug, [1900])
    await page.goto(`/app/${owner.slug}/billing`)
    await page.getByRole('button', { name: message('billing_page_cancel'), exact: true }).click()
    await expect(
      page.getByRole('button', { name: message('billing_page_resume'), exact: true }),
    ).toBeEnabled({ timeout: 30_000 })
    await pay(page, owner, TEAM_MONTHLY)
    const evidence = await settled(sql, owner.slug, [1900, 4900])
    expect(evidence.subscriptions).toHaveLength(2)
    expect(evidence.subscriptions.find((sub) => sub.plan_key === 'pro')).toMatchObject({
      status: 'active',
      cancel_at_period_end: true,
      current_period_end: pro.subscriptions[0]?.current_period_end,
    })
    expect(evidence.subscriptions.find((sub) => sub.plan_key === 'team')).toMatchObject({
      status: 'active',
      cancel_at_period_end: false,
    })
    expect(
      evidence.subscriptions.filter(
        (sub) =>
          !sub.cancel_at_period_end &&
          ['active', 'trialing', 'past_due', 'paused'].includes(sub.status),
      ),
    ).toHaveLength(1)
    expect(
      evidence.subscriptions.every(
        (sub) => new Date(sub.current_period_end).getTime() > Date.now(),
      ),
    ).toBe(true)
    for (const payment of evidence.payments) {
      expect(payment.kind).toBe('initial')
      expect(evidence.grants.filter((grant) => grant.payment_id === payment.id)).toEqual([
        expect.objectContaining({
          source: 'subscription',
          amount: payment.amount === 1900 ? 1000 : 5000,
        }),
      ])
    }
    expect(evidence.balance.available - before.balance.available).toBe(6000)
    expectReconciled(evidence)
    await page.goto(`/app/${owner.slug}/billing`)
    await expect(page.getByText(messageStart('billing_page_current_plan', 'Team\\b'))).toBeVisible()
    await expect(page.getByText(message('billing_page_overlap'))).toBeVisible()
    await saveBillingEvidence('pro-team-overlap', evidence)
  } finally {
    await sql.end()
  }
})

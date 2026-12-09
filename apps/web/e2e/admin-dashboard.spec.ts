import { randomUUID } from 'node:crypto'
import { expect, type Page, test } from '@playwright/test'
import { adminMessage, fixtureDb, hydrated, register, simulateClientIp } from './fixtures.ts'
import { stubTurnstile } from './turnstile.ts'

// 后台概况（admin-charts-console 4.1、4.2）：种子汇总行下的数字与图表、7 / 30 / 90 天切换、
// 90 天悬停显示周起止、空库空状态、读取失败时只有区块报错、静置不轮询、旧指标页跳转。

const DAY_MS = 86_400_000
const SEED_DAYS = 60

interface SeedDay {
  day: string
  registrations: number
  creditsConsumed: number
  oneTime: number
  subscription: number
}

/** 截止昨天（UTC）的 60 天汇总行：本期与上期各 30 天 */
function seedDays(): SeedDay[] {
  const yesterday = Date.UTC(
    new Date().getUTCFullYear(),
    new Date().getUTCMonth(),
    new Date().getUTCDate() - 1,
  )
  return Array.from({ length: SEED_DAYS }, (_, i) => ({
    day: new Date(yesterday - (SEED_DAYS - 1 - i) * DAY_MS).toISOString().slice(0, 10),
    registrations: (i % 5) + 1,
    creditsConsumed: 100 + i,
    oneTime: 1000 * (i % 3),
    subscription: 500,
  }))
}

const sum = (days: SeedDay[], pick: (day: SeedDay) => number) =>
  days.reduce((total, day) => total + pick(day), 0)
const integer = (value: number) => new Intl.NumberFormat('en').format(value)

async function admin(page: Page) {
  const email = `admin-dashboard-${randomUUID()}@example.com`
  await simulateClientIp(page)
  await stubTurnstile(page)
  await register(page, email)
  const sql = fixtureDb()
  try {
    await sql`update "user" set role='admin' where email=${email}`
  } finally {
    await sql.end()
  }
}

const kpi = (page: Page, key: string) =>
  page.locator('[data-slot="kpi-card"]').filter({ hasText: adminMessage(key) })
const chart = (page: Page, key: string) =>
  page
    .locator('.sc-card')
    .filter({ has: page.getByRole('heading', { name: adminMessage(key), exact: true }) })

test('种子数据下数字与图表与汇总一致，7 / 30 / 90 天切换，静置不发请求', async ({ page }) => {
  test.slow()
  const days = seedDays()
  const through = new Date(Date.now()).toISOString()
  const sql = fixtureDb()
  try {
    await sql`delete from metrics_daily where day >= ${days[0]?.day ?? ''}`
    for (const seed of days)
      await sql`insert into metrics_daily (day,registrations,total_users,total_workspaces,paid_workspaces,mrr_by_currency,credits_consumed,overage_absorbed,overage_by_model,text_completed,text_failed,text_aborted,media_succeeded,media_failed,revenue_one_time,revenue_subscription,cohort_activated,cohort_paid,funnel_through,metrics_version,data_through)
      values (${seed.day},${seed.registrations},10,5,1,${sql.json({ USD: 1200 })},${seed.creditsConsumed},3,${sql.json({ 'e2e-model': 3 })},10,1,0,0,0,${sql.json({ USD: seed.oneTime })},${sql.json({ USD: seed.subscription })},1,0,${through},2,${new Date(Date.parse(`${seed.day}T00:00:00Z`) + DAY_MS).toISOString()})`
    await admin(page)
    await page.clock.install()
    await page.goto('/admin')
    await hydrated(page)

    const current = days.slice(-30)
    const previous = days.slice(-60, -30)
    const registrations = sum(current, (day) => day.registrations)
    await expect(kpi(page, 'admin_dashboard_registrations')).toContainText(integer(registrations))
    await expect(kpi(page, 'admin_dashboard_credits_consumed')).toContainText(
      integer(sum(current, (day) => day.creditsConsumed)),
    )
    const revenue = sum(current, (day) => day.oneTime + day.subscription) / 100
    await expect(kpi(page, 'admin_dashboard_revenue')).toContainText(
      new Intl.NumberFormat('en', { style: 'currency', currency: 'USD' })
        .format(revenue)
        .replace(/\.00$/, ''),
    )
    const growth = Math.round(
      ((registrations - sum(previous, (day) => day.registrations)) /
        sum(previous, (day) => day.registrations)) *
        100,
    )
    await expect(kpi(page, 'admin_dashboard_registrations')).toContainText(
      growth === 0 ? '0%' : `${growth > 0 ? '+' : '−'}${Math.abs(growth)}%`,
    )
    // 付费转化：本期注册里付过款的 0 人 → 0%
    await expect(kpi(page, 'admin_dashboard_paid_conversion')).toContainText('0%')

    // 新注册图最后一根柱子：键盘聚焦默认选最后一点，提示写当天人数
    const signups = chart(page, 'admin_dashboard_registrations')
    await signups.locator('[data-slot="chart-plot"]').focus()
    await expect(signups.getByRole('status')).toContainText(
      integer(days.at(-1)?.registrations ?? 0),
    )

    // 静置 3 分钟（推进页面时钟）：不轮询
    const requests: string[] = []
    page.on('request', (request) => requests.push(request.url()))
    await page.clock.runFor(180_000)
    expect(requests).toEqual([])

    // 7 天：地址参数与数字一起变
    await page
      .getByRole('button', { name: adminMessage('admin_dashboard_range_7'), exact: true })
      .click()
    await expect(page).toHaveURL(/[?&]range=7\b/)
    await expect(kpi(page, 'admin_dashboard_registrations')).toContainText(
      integer(sum(days.slice(-7), (day) => day.registrations)),
    )
    await expect(
      page.getByRole('button', { name: adminMessage('admin_dashboard_range_7'), exact: true }),
    ).toHaveAttribute('aria-pressed', 'true')

    // 90 天：按周合并，提示写一周的起止（两个日期）
    await page
      .getByRole('button', { name: adminMessage('admin_dashboard_range_90'), exact: true })
      .click()
    await expect(page).toHaveURL(/[?&]range=90\b/)
    await expect(kpi(page, 'admin_dashboard_registrations')).toContainText(
      integer(sum(days, (day) => day.registrations)),
    )
    await signups.locator('[data-slot="chart-plot"]').focus()
    await expect(signups.getByRole('status')).toContainText(/\d{2}\/\d{2} – \d{2}\/\d{2}/)

    // 回到 30 天：地址不带 range
    await page
      .getByRole('button', { name: adminMessage('admin_dashboard_range_30'), exact: true })
      .click()
    await expect(page).not.toHaveURL(/range=/)
  } finally {
    await sql`delete from metrics_daily where day >= ${days[0]?.day ?? ''}`
    await sql.end()
  }
})

test('没有汇总数据时显示空状态', async ({ page }) => {
  test.slow()
  const days = seedDays()
  const sql = fixtureDb()
  try {
    await sql`delete from metrics_daily where day >= ${days[0]?.day ?? ''}`
    await admin(page)
    await page.goto('/admin')
    await expect(page.getByText(adminMessage('admin_dashboard_registrations_empty'))).toBeVisible()
    await expect(page.getByText(adminMessage('admin_dashboard_revenue_empty'))).toBeVisible()
    await expect(page.getByText(adminMessage('admin_dashboard_funnel_empty'))).toBeVisible()
    await expect(page.getByText(adminMessage('admin_dashboard_retention_empty'))).toBeVisible()
  } finally {
    await sql.end()
  }
})

test('指标读取失败时只有指标区块报错，可重试；侧栏与公开首页照常', async ({ page }) => {
  test.slow()
  await admin(page)
  await page.goto('/admin')
  await hydrated(page)
  // 让切换范围时读取指标的服务端调用失败（待处理照常返回）
  let fail = true
  await page.route('**/_serverFn/**', async (route) => {
    const body = route.request().postData() ?? ''
    if (fail && /range/.test(`${route.request().url()} ${body}`))
      return route.fulfill({ status: 500, body: 'boom' })
    return route.continue()
  })
  await page
    .getByRole('button', { name: adminMessage('admin_dashboard_range_7'), exact: true })
    .click()
  await expect(
    page.getByRole('heading', { name: adminMessage('admin_dashboard_metrics_error') }),
  ).toBeVisible()
  await expect(
    page.getByRole('list', { name: adminMessage('admin_dashboard_pending') }),
  ).toBeVisible()
  await expect(page.getByRole('navigation').first()).toBeVisible()
  expect((await page.request.get('/')).status()).toBe(200)
  fail = false
  await page.getByRole('button', { name: adminMessage('admin_dashboard_retry') }).click()
  await expect(
    page.getByRole('heading', { name: adminMessage('admin_dashboard_metrics_error') }),
  ).toHaveCount(0)
  await expect(kpi(page, 'admin_dashboard_registrations')).toBeVisible()
})

test('旧指标页跳到概况', async ({ page }) => {
  test.slow()
  await admin(page)
  await page.goto('/admin/metrics?from=2003-01-01&to=2003-01-02')
  await expect(page).toHaveURL(/\/admin\/?$/)
  await expect(
    page.getByRole('heading', { name: adminMessage('admin_overview'), exact: true }),
  ).toBeVisible()
})

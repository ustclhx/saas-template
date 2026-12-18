import { randomUUID } from 'node:crypto'
import { expect, type Page, type Request, test } from '@playwright/test'
import { METRICS_VERSION } from '@saas/db'
import { markMetricsVerified } from '../test/metrics-verified.ts'
import {
  adminMessage,
  fillMessage,
  fixtureDb,
  hydrated,
  message,
  refuseDatabaseConnections,
  register,
  simulateClientIp,
} from './fixtures.ts'
import { stubTurnstile } from './turnstile.ts'

// 后台概况（admin-charts-console 4.1、4.2）：种子汇总行下的数字与图表、7 / 30 / 90 天切换、
// 90 天悬停显示周起止、付款人数 / 漏斗 / 留存、上期为 0 与数据不全时较上期为「—」、只有退款时收入图可查看、
// 手机宽度多币种不溢出、空库空状态、读取失败时只有区块报错、鉴权读取失败可重试、静置不轮询、旧指标页跳转。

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
const percent = (ratio: number) =>
  new Intl.NumberFormat('en', { style: 'percent', maximumFractionDigits: 1 }).format(ratio)
const isoDay = (offset: number) =>
  new Date(
    Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate()) +
      offset * DAY_MS,
  )
    .toISOString()
    .slice(0, 10)

type Sql = ReturnType<typeof fixtureDb>
/** 同一次漏斗刷新：所有行的完成标记相同，付费转化才算可信 */
const FUNNEL_THROUGH = new Date().toISOString()

/** 一行逐日汇总；current 为 true 的行算入本期付款（cohort_paid） */
async function insertDay(
  sql: Sql,
  seed: SeedDay & {
    paid?: number
    funnelThrough?: string | null | undefined
    revenueOneTime?: Record<string, number>
    refundsOneTime?: Record<string, number>
  },
) {
  await sql`insert into metrics_daily (day,registrations,total_users,total_workspaces,paid_workspaces,mrr_by_currency,credits_consumed,overage_absorbed,overage_by_model,text_completed,text_failed,text_aborted,media_succeeded,media_failed,revenue_one_time,revenue_subscription,refunds_one_time,cohort_activated,cohort_paid,funnel_through,metrics_version,data_through)
    values (${seed.day},${seed.registrations},10,5,1,${sql.json({ USD: 1200 })},${seed.creditsConsumed},3,${sql.json({ 'e2e-model': 3 })},10,1,0,0,0,${sql.json(seed.revenueOneTime ?? { USD: seed.oneTime })},${sql.json({ USD: seed.subscription })},${sql.json(seed.refundsOneTime ?? {})},1,${seed.paid ?? 0},${seed.funnelThrough === undefined ? FUNNEL_THROUGH : seed.funnelThrough},${METRICS_VERSION},${new Date(Date.parse(`${seed.day}T00:00:00Z`) + DAY_MS).toISOString()})`
  await markMetricsVerified(sql, [seed.day])
}

/** 昨天一笔已付的一次性购买，让付款人数为 1；返回清理函数 */
async function seedPayment(sql: Sql) {
  const [user, workspace, plan, price, purchase] = [
    randomUUID(),
    randomUUID(),
    randomUUID(),
    randomUUID(),
    randomUUID(),
  ]
  await sql`insert into "user" (id,name,email) values (${user},'Dashboard e2e',${`${user}@example.com`})`
  await sql`insert into organization (id,name,slug) values (${workspace},'Dashboard e2e',${workspace})`
  await sql`insert into plan (id,key,name,type,credits,features) values (${plan},${plan},'Dashboard e2e','credit_pack',1,'{}')`
  await sql`insert into plan_price (id,plan_id,provider,provider_price_id,amount,currency) values (${price},${plan},'stripe',${price},1000,'USD')`
  await sql`insert into purchase (id,workspace_id,user_id,plan_id,plan_price_id,provider,provider_order_id,status,amount,currency) values (${purchase},${workspace},${user},${plan},${price},'stripe',${purchase},'paid',1000,'USD')`
  await sql`insert into payment (id,workspace_id,provider,provider_payment_id,purchase_id,kind,amount,currency,paid_at) values (${randomUUID()},${workspace},'stripe',${randomUUID()},${purchase},'one_time',1000,'USD',${`${isoDay(-1)}T10:00:00Z`})`
  return async () => {
    await sql`delete from payment where workspace_id=${workspace}`
    await sql`delete from purchase where id=${purchase}`
    await sql`delete from plan_price where id=${price}`
    await sql`delete from plan where id=${plan}`
    await sql`delete from organization where id=${workspace}`
    await sql`delete from "user" where id=${user}`
  }
}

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
/** 卡片的数字与「较上期」后的变化 */
const kpiValue = (page: Page, key: string) => kpi(page, key).locator('.sc-kpi-value')
const kpiDelta = (page: Page, key: string) => kpi(page, key).locator('.sc-delta')
const chart = (page: Page, key: string) =>
  page
    .locator('.sc-card')
    .filter({ has: page.getByRole('heading', { name: adminMessage(key), exact: true }) })

test('种子数据下数字与图表与汇总一致，7 / 30 / 90 天切换，静置不发请求', async ({ page }) => {
  test.slow()
  const days = seedDays()
  const sql = fixtureDb()
  // 最近一个已过完第 1 周的注册周（与 readAdminDashboard 的 latestCohortWeek 一致）
  const end = Date.parse(`${isoDay(-1)}T00:00:00Z`) - 13 * DAY_MS
  const cohortWeek = new Date(end - ((new Date(end).getUTCDay() + 6) % 7) * DAY_MS)
    .toISOString()
    .slice(0, 10)
  let unpay = async () => {}
  try {
    await sql`delete from metrics_daily where day >= ${days[0]?.day ?? ''}`
    await sql`delete from metrics_cohort_weekly where cohort_week >= ${days[0]?.day ?? ''}`
    // 本期每天 1 人至今付过款、上期 0 人：付费转化上期为 0，较上期显示「—」而不是「+x 个点」
    for (const [index, seed] of days.entries())
      await insertDay(sql, { ...seed, paid: index >= SEED_DAYS - 30 ? 1 : 0 })
    await sql`insert into metrics_cohort_weekly (cohort_week,week_offset,cohort_size,retained,data_through)
      values (${cohortWeek},1,10,4,${new Date().toISOString()})`
    unpay = await seedPayment(sql)
    await admin(page)
    await page.clock.install()
    // 横幅首次读取的结局：请求成功收完正文（requestfinished）为 'ok'，请求失败（含响应头 200 后正文中断，
    // 此时 response.finished() 会一直挂起，只有 requestfailed 会发出）写明原因。在请求事件里同步登记两个监听，不会错过结局。
    const bannerRead = new Promise<string>((resolve) => {
      const onRequest = (request: Request) => {
        const id = request.url().split('/_serverFn/')[1] ?? ''
        if (!Buffer.from(id, 'base64url').toString().includes('getImpersonation')) return
        page.off('request', onRequest)
        const onFinished = async (done: Request) => {
          if (done !== request) return
          const status = (await done.response())?.status()
          resolve(status === 200 ? 'ok' : `模拟登录横幅读取返回 HTTP ${status}`)
        }
        const onFailed = (failed: Request) => {
          if (failed === request)
            resolve(`模拟登录横幅读取失败：${failed.failure()?.errorText ?? '未知原因'}`)
        }
        page.on('requestfinished', onFinished)
        page.on('requestfailed', onFailed)
      }
      page.on('request', onRequest)
    })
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
    const none = adminMessage('admin_dashboard_none')
    await expect(kpiDelta(page, 'admin_dashboard_registrations')).toHaveText(
      growth === 0 ? '0%' : `${growth > 0 ? '+' : '−'}${Math.abs(growth)}%`,
    )
    // 付费转化：本期注册里 30 人付过款；上期为 0，较上期为「—」
    await expect(kpiValue(page, 'admin_dashboard_paid_conversion')).toHaveText(
      percent(30 / registrations),
    )
    await expect(kpiDelta(page, 'admin_dashboard_paid_conversion')).toHaveText(none)
    // 付款人数：昨天一笔已付款，上期没有
    await expect(kpiValue(page, 'admin_dashboard_paying_users')).toHaveText('1')
    await expect(kpiDelta(page, 'admin_dashboard_paying_users')).toHaveText(none)
    // 漏斗：注册、成功生成过（每天 1 人）、付过款（每天 1 人），占注册人数的比例
    const funnel = chart(page, 'admin_dashboard_funnel')
    await expect(funnel).toContainText(integer(registrations))
    const note = (digits: number) =>
      adminMessage('admin_dashboard_funnel_note').replace(
        '{percent}',
        new Intl.NumberFormat('en', { style: 'percent', maximumFractionDigits: digits }).format(
          30 / registrations,
        ),
      )
    await expect(funnel.locator('.sc-funnel-note')).toHaveText([note(0), note(1)])
    // 留存：最近一个注册周第 1 周 4 / 10
    await expect(chart(page, 'admin_dashboard_retention')).toContainText('40%')

    // 新注册图最后一根柱子：键盘聚焦默认选最后一点，提示写当天人数
    const signups = chart(page, 'admin_dashboard_registrations')
    await signups.locator('[data-slot="chart-plot"]').focus()
    // 只比提示里的人数元素（整段提示还含日期）：按人数文案键拼出整句精确比较，「12 people」不能满足「2 people」
    const lastSignups = days.at(-1)?.registrations ?? 0
    await expect(signups.getByRole('status').getByTestId('registrations-tooltip-count')).toHaveText(
      fillMessage(
        adminMessage(
          lastSignups === 1 ? 'admin_dashboard_people_one' : 'admin_dashboard_people_other',
        ),
        { count: integer(lastSignups) },
      ),
    )

    // 模拟登录横幅水合后读一次（空闲回调，最长 2 秒；读取超过 10 秒会被中止并退避重试，见 impersonation-banner.tsx）。
    // 假时钟下一次快进 3 分钟会把还在途中的首次读取判成超时、触发重试，所以先让首次读取成功完成，
    // 再开始计静置期：静置期内任何请求（含横幅读取的重试）都算轮询。
    await page.clock.runFor(2_500)
    // 等首次读取成功收完正文，失败或 30 秒仍无结局就立即判失败（不拖到测试总超时）
    let timer: NodeJS.Timeout | undefined
    const outcome = await Promise.race([
      bannerRead,
      new Promise<string>((resolve) => {
        timer = setTimeout(
          () => resolve('模拟登录横幅首次读取 30 秒内没有结束（没发出或正文一直没收完）'),
          30_000,
        )
      }),
    ]).finally(() => clearTimeout(timer))
    expect(outcome).toBe('ok')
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
    // 最后一周不满 7 天时只写一个日期（当天是周边界时只含 1 天），所以左移一格取完整的一周
    await page.keyboard.press('ArrowLeft')
    await expect(signups.getByRole('status')).toContainText(/\d{2}\/\d{2} – \d{2}\/\d{2}/)

    // 回到 30 天：地址不带 range
    await page
      .getByRole('button', { name: adminMessage('admin_dashboard_range_30'), exact: true })
      .click()
    await expect(page).not.toHaveURL(/range=/)
  } finally {
    await sql`delete from metrics_daily where day >= ${days[0]?.day ?? ''}`
    await sql`delete from metrics_cohort_weekly where cohort_week >= ${days[0]?.day ?? ''}`
    await unpay()
    await sql.end()
  }
})

test('数据不全时较上期与漏斗为「—」；只有退款时收入图仍可查看；手机宽度多币种不溢出', async ({
  page,
}) => {
  test.slow()
  await page.setViewportSize({ width: 390, height: 844 })
  const days = seedDays().slice(-14)
  const currencies = ['AUD', 'CAD', 'CHF', 'EUR', 'GBP', 'JPY', 'SEK', 'USD']
  const sql = fixtureDb()
  // 首个用户注册以前缺的汇总按 0 算；全新的测试库里用户都是今天注册的，
  // 先放一个更早注册的用户，漏掉的那天才算数据不全
  const early = randomUUID()
  try {
    await sql`insert into "user" (id,name,email,created_at) values (${early},'Dashboard e2e',${`${early}@example.com`},${`${seedDays()[0]?.day}T00:00:00Z`})`
    await sql`delete from metrics_daily where day >= ${seedDays()[0]?.day ?? ''}`
    for (const [index, seed] of days.entries()) {
      // 上期漏一天汇总；本期有一天漏斗未刷新
      if (index === 3) continue
      await insertDay(sql, {
        ...seed,
        oneTime: 0,
        subscription: 0,
        revenueOneTime:
          index === 0 ? Object.fromEntries(currencies.map((code) => [code, 1000])) : {},
        // 本期只有昨天一笔 20 美元退款，没有收入
        refundsOneTime: index === days.length - 1 ? { USD: 2000 } : {},
        funnelThrough: index === days.length - 2 ? null : undefined,
      })
    }
    await admin(page)
    await page.goto('/admin?range=7')
    await hydrated(page)
    const none = adminMessage('admin_dashboard_none')
    await expect(kpiDelta(page, 'admin_dashboard_registrations')).toHaveText(none)
    await expect(kpiDelta(page, 'admin_dashboard_credits_consumed')).toHaveText(none)
    await expect(kpiValue(page, 'admin_dashboard_paid_conversion')).toHaveText(none)
    // 漏斗第二、三步与付费转化同一口径：显示「—」，不写占比
    const funnel = chart(page, 'admin_dashboard_funnel')
    await expect(funnel.getByText(none, { exact: true })).toHaveCount(2)
    await expect(funnel.locator('.sc-funnel-note')).toHaveCount(0)

    // 8 种币种：切换按钮换行，页面不横向溢出
    const tabs = page.getByRole('group', { name: adminMessage('admin_dashboard_currency') })
    await expect(tabs.getByRole('button')).toHaveCount(currencies.length)
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
    await tabs.getByRole('button', { name: 'USD', exact: true }).click()

    // 只有退款：收入卡为负，收入图不显示空状态，键盘聚焦能看到退款
    const revenue = chart(page, 'admin_dashboard_revenue_title')
    await expect(revenue.getByText(adminMessage('admin_dashboard_revenue_empty'))).toHaveCount(0)
    await revenue.locator('[data-slot="chart-plot"]').focus()
    await expect(revenue.getByRole('status')).toContainText(adminMessage('admin_dashboard_refunds'))
    await expect(revenue.getByRole('status')).toContainText('−$20')
  } finally {
    await sql`delete from metrics_daily where day >= ${seedDays()[0]?.day ?? ''}`
    await sql`delete from "user" where id=${early}`
    await sql.end()
  }
})

test('没有汇总数据时显示空状态', async ({ page }) => {
  test.slow()
  const sql = fixtureDb()
  try {
    // 删到一年前：别的用例或截图中断时留下的更早汇总行会让区间锚到那天
    await sql`delete from metrics_daily where day >= ${isoDay(-400)}`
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

test('数据库拒绝连接时直接打开后台是可重试的 503 错误页，恢复后重试回到概况', async ({ page }) => {
  test.slow()
  await admin(page)
  const restore = await refuseDatabaseConnections()
  let restored = false
  try {
    const response = await page.goto('/admin?range=7')
    expect(response?.status()).toBe(503)
    await expect(
      page.getByRole('heading', { name: message('marketing_unavailable_title') }),
    ).toBeVisible()
    await expect(page.getByText(message('marketing_unavailable_body'))).toBeVisible()
    // 鉴权闭合：不渲染任何后台内容
    await expect(page.locator('[data-slot="kpi-card"]')).toHaveCount(0)
    await hydrated(page)
    await restore()
    restored = true
    await page.getByRole('button', { name: message('marketing_error_retry') }).click()
    // 重试重新核验管理员并读取概况，机器繁忙时可能要十几秒
    await expect(kpi(page, 'admin_dashboard_registrations')).toBeVisible({ timeout: 30_000 })
    await expect(page).toHaveURL(/\/admin\?range=7$/)
  } finally {
    if (!restored) await restore()
  }
})

test('后台内导航时鉴权读取失败显示可重试的错误页，恢复后重试回到概况', async ({ page }) => {
  test.slow()
  await admin(page)
  await page.goto('/admin/audit')
  await hydrated(page)
  let fail = true
  await page.route('**/_serverFn/**', (route) => {
    const id = route.request().url().split('/_serverFn/')[1]?.split('?')[0] ?? ''
    if (fail && Buffer.from(id, 'base64url').toString().includes('getAdminViewer'))
      return route.fulfill({ status: 500, body: 'database unavailable' })
    return route.continue()
  })
  await page.getByRole('link', { name: adminMessage('admin_overview'), exact: true }).click()
  await expect(
    page.getByRole('heading', { name: message('marketing_unavailable_title') }),
  ).toBeVisible()
  fail = false
  await page.getByRole('button', { name: message('marketing_error_retry') }).click()
  await expect(kpi(page, 'admin_dashboard_registrations')).toBeVisible()
  await expect(page).toHaveURL(/\/admin\/?$/)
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

import { env } from 'cloudflare:workers'
import { UNASSIGNED_SITE } from '@saas/config'
import { createDb, METRICS_VERSION, populationDigests, populationDigestsBySite } from '@saas/db'
import { newId } from '@saas/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { refreshCohortRetention, runMetricsDailyRound } from '../src/cron/metrics-daily.ts'

// 多站每日汇总（split-multisite-stats）：选用 2009 年日期区间（晚于其他汇总用例），避免影响 1997/1999/2001/2007 并发用例。
const db = createDb(env.HYPERDRIVE)
const day0 = '2009-05-04' // 周一（便于核对第 1 周留存）
const day1 = '2009-05-11' // 下周一（跨天退款 + 第 1 周留存活跃）
const runDay = '2009-05-18' // 下下周一（2009-05-04 同期群第 1 周已过完）
const emptyDay = '1970-06-15' // 远早于所有用例，用于验证无未归属数据时不写 __unassigned__ 行
const t0 = '2009-05-04T10:00:00Z'
const t1 = '2009-05-11T10:00:00Z'

const userAlpha = newId()
const userAlphaTest = newId()
const userBeta = newId()
const userBetaAdmin = newId()
const userGamma = newId()
const userUnassigned = newId()
const allUsers = [userAlpha, userAlphaTest, userBeta, userBetaAdmin, userGamma, userUnassigned]

const wsAlpha = userAlpha
const wsAlphaTest = userAlphaTest
const wsBeta = userBeta
const wsBetaAdmin = userBetaAdmin
const wsGamma = userGamma
const wsUnassigned = userUnassigned
const allSpaces = [wsAlpha, wsAlphaTest, wsBeta, wsBetaAdmin, wsGamma, wsUnassigned]

const planId = newId()
const priceUsd = newId()
const priceEur = newId()
const subAlphaTest = newId()
const purchaseAlpha = newId()
const purchaseBeta = newId()
const paymentAlpha = newId()
const paymentBeta = newId()
const paymentAlphaTest = newId()
const convAlpha = newId()
const convBeta = newId()
const convCrossGamma = newId()
const convUnassigned = newId()
const msgAlphaOk = newId()
const msgAlphaFail = newId()
const msgBetaOk = newId()
const msgBetaUser = newId()
const msgCrossGammaOk = newId()
const msgCrossGammaUser = newId()
const msgUnassignedOk = newId()
const holdAlpha = newId()
const taskBeta = newId()
const taskGamma = newId()
const wsUnassignedTestOwned = newId()
const ledgerUnassignedTestOwned = newId()

type Money = Record<string, number>
type MetricsRow = {
  day: string
  site?: string
  registrations: number
  total_users: number
  total_workspaces: number
  paid_workspaces: number
  mrr_by_currency: Money
  credits_consumed: string
  daily_grant_count: number
  daily_grant_credits: string
  credits_granted: string
  overage_absorbed: string
  text_completed: number
  text_failed: number
  text_aborted: number
  media_succeeded: number | null
  media_failed: number | null
  revenue_one_time: Money
  revenue_subscription: Money
  refunds_one_time: Money
  refunds_subscription: Money
  paying_users: number
  cohort_activated: number
  cohort_paid: number
  population_digest: string | null
  metrics_version: number
}

function sumMoney(rows: MetricsRow[], key: keyof MetricsRow): Money {
  const out: Money = {}
  for (const row of rows) {
    const bag = row[key] as Money
    for (const [currency, value] of Object.entries(bag ?? {})) {
      out[currency] = (out[currency] ?? 0) + value
    }
  }
  return out
}

beforeAll(async () => {
  const sql = db.$client
  await sql`insert into "user" (id, name, email, role, test_account, site, created_at) values
    (${userAlpha}, 'Alpha', ${`${userAlpha}@alpha.invalid`}, 'user', false, 'alpha', ${t0}),
    (${userAlphaTest}, 'AlphaTest', ${`${userAlphaTest}@alpha.invalid`}, 'user', true, 'alpha', ${t0}),
    (${userBeta}, 'Beta', ${`${userBeta}@beta.invalid`}, 'user', false, 'beta', ${t0}),
    (${userBetaAdmin}, 'BetaAdmin', ${`${userBetaAdmin}@beta.invalid`}, 'admin', false, 'beta', ${t0}),
    (${userGamma}, 'Gamma', ${`${userGamma}@gamma.invalid`}, 'user', false, 'gamma', ${t0}),
    (${userUnassigned}, 'Legacy', ${`${userUnassigned}@legacy.invalid`}, 'user', false, null, ${t0})`

  for (const [id, site] of [
    [wsAlpha, 'alpha'],
    [wsAlphaTest, 'alpha'],
    [wsBeta, 'beta'],
    [wsBetaAdmin, 'beta'],
    [wsGamma, 'gamma'],
    [wsUnassigned, null],
  ] as const) {
    await sql`insert into organization (id, name, slug, is_personal, site, created_at)
      values (${id}, 'WS', ${`ms-${id.slice(-10)}`}, true, ${site}, ${t0})`
    await sql`insert into member (id, organization_id, user_id, role, created_at)
      values (${newId()}, ${id}, ${id}, 'owner', ${t0})`
  }

  await sql`insert into plan (id, key, name, type, credits, features)
    values (${planId}, ${planId}, 'MS Plan', 'subscription', 100, '{}')`
  await sql`insert into plan_price (id, plan_id, provider, provider_price_id, interval, amount, currency) values
    (${priceUsd}, ${planId}, 'stripe', ${priceUsd}, 'month', 2000, 'USD'),
    (${priceEur}, ${planId}, 'stripe', ${priceEur}, 'year', 12000, 'EUR')`

  // 订阅：alpha USD 2000/月，beta EUR 1000/月，alpha 测试账号不计入
  await sql`insert into subscription (id, workspace_id, plan_id, plan_price_id, provider, provider_subscription_id, status, cancel_at_period_end, current_period_start, current_period_end, last_event_at, created_at) values
    (${newId()}, ${wsAlpha}, ${planId}, ${priceUsd}, 'stripe', ${newId()}, 'active', false, ${t0}, '2009-06-04T00:00:00Z', ${t0}, ${t0}),
    (${newId()}, ${wsBeta}, ${planId}, ${priceEur}, 'stripe', ${newId()}, 'active', false, ${t0}, '2009-06-04T00:00:00Z', ${t0}, ${t0}),
    (${subAlphaTest}, ${wsAlphaTest}, ${planId}, ${priceUsd}, 'stripe', ${newId()}, 'active', false, ${t0}, '2009-06-04T00:00:00Z', ${t0}, ${t0})`

  // 一次性购买与付款（含跨天退款与测试账号订阅付款）
  await sql`insert into purchase (id, workspace_id, user_id, plan_id, plan_price_id, provider, provider_order_id, status, amount, currency, paid_at, created_at) values
    (${purchaseAlpha}, ${wsAlpha}, ${userAlpha}, ${planId}, ${priceUsd}, 'stripe', ${purchaseAlpha}, 'paid', 1500, 'USD', ${t0}, ${t0}),
    (${purchaseBeta}, ${wsBeta}, ${userBeta}, ${planId}, ${priceEur}, 'stripe', ${purchaseBeta}, 'paid', 3000, 'EUR', ${t0}, ${t0})`
  await sql`insert into payment (id, workspace_id, provider, provider_payment_id, purchase_id, subscription_id, kind, amount, refunded_amount, currency, status, paid_at, created_at, updated_at) values
    (${paymentAlpha}, ${wsAlpha}, 'stripe', ${newId()}, ${purchaseAlpha}, null, 'one_time', 1500, 500, 'USD', 'partially_refunded', ${t0}, ${t0}, ${t1}),
    (${paymentBeta}, ${wsBeta}, 'stripe', ${newId()}, ${purchaseBeta}, null, 'one_time', 3000, 0, 'EUR', 'succeeded', ${t0}, ${t0}, ${t0}),
    (${paymentAlphaTest}, ${wsAlphaTest}, 'stripe', ${newId()}, null, ${subAlphaTest}, 'initial', 9999, 0, 'USD', 'succeeded', ${t0}, ${t0}, ${t0})`
  await sql`insert into payment_refund (id, workspace_id, payment_id, provider, provider_refund_id, amount, currency, created_at)
    values (${newId()}, ${wsAlpha}, ${paymentAlpha}, 'stripe', ${newId()}, 500, 'USD', ${t1})`

  // 积分流水：含 user_id IS NULL 的发放与每日赠送，以及跨站管理员（beta）在 alpha 空间消耗 888（必须被全局剔除）
  await sql`insert into credit_ledger (id, workspace_id, user_id, type, ref_type, delta, created_at) values
    (${newId()}, ${wsAlpha}, null, 'grant', 'daily', 40, ${t0}),
    (${newId()}, ${wsAlpha}, ${userAlpha}, 'consume', 'ai_message', -25, ${t0}),
    (${newId()}, ${wsAlpha}, ${userBetaAdmin}, 'consume', 'ai_message', -888, ${t0}),
    (${newId()}, ${wsBeta}, null, 'grant', 'signup', 100, ${t0}),
    (${newId()}, ${wsBeta}, ${userBeta}, 'consume', 'ai_task', -60, ${t1}),
    (${newId()}, ${wsUnassigned}, null, 'grant', 'daily', 15, ${t0}),
    (${newId()}, ${wsAlphaTest}, null, 'grant', 'daily', 999, ${t0}),
    (${newId()}, ${wsBetaAdmin}, ${userBetaAdmin}, 'consume', 'ai_message', -888, ${t0})`

  // 对话、消息与超额（含 gamma 正常成员在 beta 空间的跨站激活/留存、以及未归属空间的文字回复）
  await sql`insert into ai_conversation (id, workspace_id, user_id, model_key, created_at) values
    (${convAlpha}, ${wsAlpha}, ${userAlpha}, 'model-a', ${t0}),
    (${convBeta}, ${wsBeta}, ${userBeta}, 'model-b', ${t0}),
    (${convCrossGamma}, ${wsBeta}, ${userGamma}, 'model-b', ${t0}),
    (${convUnassigned}, ${wsUnassigned}, ${userUnassigned}, 'model-u', ${t0})`
  await sql`insert into credit_hold (id, workspace_id, user_id, amount, status, ref_type, ref_id, overage_absorbed, created_at, updated_at)
    values (${holdAlpha}, ${wsAlpha}, ${userAlpha}, 50, 'captured', 'ai_message', ${msgAlphaOk}, 12, ${t0}, ${t0})`
  await sql`insert into ai_message (id, conversation_id, workspace_id, role, model_key, status, hold_id, created_at, updated_at) values
    (${msgAlphaOk}, ${convAlpha}, ${wsAlpha}, 'assistant', 'model-a', 'completed', ${holdAlpha}, ${t0}, ${t0}),
    (${msgAlphaFail}, ${convAlpha}, ${wsAlpha}, 'assistant', 'model-a', 'failed', null, ${t0}, ${t0}),
    (${msgBetaOk}, ${convBeta}, ${wsBeta}, 'assistant', 'model-b', 'completed', null, ${t0}, ${t0}),
    (${msgBetaUser}, ${convBeta}, ${wsBeta}, 'user', 'model-b', 'completed', null, ${t1}, ${t1}),
    (${msgCrossGammaOk}, ${convCrossGamma}, ${wsBeta}, 'assistant', 'model-b', 'completed', null, ${t0}, ${t0}),
    (${msgCrossGammaUser}, ${convCrossGamma}, ${wsBeta}, 'user', 'model-b', 'completed', null, ${t1}, ${t1}),
    (${msgUnassignedOk}, ${convUnassigned}, ${wsUnassigned}, 'assistant', 'model-u', 'completed', null, ${t0}, ${t0})`

  // 媒体任务
  await sql`insert into ai_task (id, workspace_id, user_id, kind, provider, provider_request_key, model_key, status, input, pricing, deadline_at, created_at, updated_at, finished_at) values
    (${taskBeta}, ${wsBeta}, ${userBeta}, 'image', 'fal', ${newId()}, 'img-1', 'succeeded', '{}'::jsonb, '{"mode":"per_call","credits":10}'::jsonb, ${t1}, ${t0}, ${t0}, ${t0}),
    (${taskGamma}, ${wsGamma}, ${userGamma}, 'video', 'fal', ${newId()}, 'vid-1', 'failed', '{}'::jsonb, '{"mode":"per_call","credits":20}'::jsonb, ${t1}, ${t0}, ${t0}, ${t0})`
})

afterAll(async () => {
  const sql = createDb(env.HYPERDRIVE_MIGRATOR).$client
  await sql`delete from metrics_daily where (day >= '2009-01-01' and day <= '2009-06-01') or (day >= '1970-01-01' and day <= '1970-07-01')`
  await sql`delete from metrics_daily_site where (day >= '2009-01-01' and day <= '2009-06-01') or (day >= '1970-01-01' and day <= '1970-07-01')`
  await sql`delete from metrics_cohort_weekly where (cohort_week >= '2009-01-01' and cohort_week <= '2009-06-01') or (cohort_week >= '1970-01-01' and cohort_week <= '1970-07-01')`
  await sql`delete from metrics_cohort_weekly_site where (cohort_week >= '2009-01-01' and cohort_week <= '2009-06-01') or (cohort_week >= '1970-01-01' and cohort_week <= '1970-07-01')`
  await sql`delete from ai_task where id in (${taskBeta}, ${taskGamma})`
  await sql`delete from ai_message where conversation_id in (${convAlpha}, ${convBeta}, ${convCrossGamma}, ${convUnassigned})`
  await sql`delete from ai_conversation where id in (${convAlpha}, ${convBeta}, ${convCrossGamma}, ${convUnassigned})`
  await sql`delete from credit_hold where id = ${holdAlpha}`
  const cleanupSpaces = [wsUnassignedTestOwned, ...allSpaces] as const
  await sql`delete from credit_ledger where workspace_id in ${sql(cleanupSpaces)}`
  await sql`delete from payment_refund where payment_id = ${paymentAlpha}`
  await sql`delete from payment where id in (${paymentAlpha}, ${paymentBeta}, ${paymentAlphaTest})`
  await sql`delete from purchase where id in (${purchaseAlpha}, ${purchaseBeta})`
  await sql`delete from subscription where workspace_id in ${sql(allSpaces)}`
  await sql`delete from plan_price where plan_id = ${planId}`
  await sql`delete from plan where id = ${planId}`
  await sql`delete from member where organization_id in ${sql(cleanupSpaces)}`
  await sql`delete from organization where id in ${sql(cleanupSpaces)}`
  await sql`delete from "user" where id in ${sql(allUsers)}`
})

describe('多站每日汇总 runMetricsDailyRound', () => {
  it('单站（sites 为空）完全跳过分站表，不写入任何行', async () => {
    await runMetricsDailyRound(db, runDay, new Date(), { sites: [] })
    const siteRows =
      await db.$client`select * from metrics_daily_site where day >= '2009-01-01' and day <= '2009-06-01'`
    const cohortRows =
      await db.$client`select * from metrics_cohort_weekly_site where cohort_week >= '2009-01-01' and cohort_week <= '2009-06-01'`
    expect(siteRows).toHaveLength(0)
    expect(cohortRows).toHaveLength(0)
  })

  it('3 站 + 未归属行逐日按币种与部署全量完全对平，留存分站准确', async () => {
    await runMetricsDailyRound(db, runDay, new Date(), { sites: ['alpha', 'beta', 'gamma'] })

    for (const checkDay of [day0, day1, runDay]) {
      const [deploy] = await db.$client<MetricsRow[]>`
        select * from metrics_daily where day = ${checkDay}`
      const siteRows = await db.$client<MetricsRow[]>`
        select * from metrics_daily_site where day = ${checkDay} order by site`
      expect(deploy).toBeDefined()
      expect(siteRows.map((r) => r.site).sort()).toEqual(
        [UNASSIGNED_SITE, 'alpha', 'beta', 'gamma'].sort(),
      )

      const sumInt = (pick: (r: MetricsRow) => number) =>
        siteRows.reduce((acc, r) => acc + pick(r), 0)
      const sumBig = (pick: (r: MetricsRow) => string) =>
        siteRows.reduce((acc, r) => acc + BigInt(pick(r)), 0n)

      expect(sumInt((r) => r.registrations)).toBe(deploy?.registrations)
      expect(sumInt((r) => r.paid_workspaces)).toBe(deploy?.paid_workspaces)
      expect(sumBig((r) => r.credits_consumed)).toBe(BigInt(deploy?.credits_consumed ?? '0'))
      expect(sumInt((r) => r.daily_grant_count)).toBe(deploy?.daily_grant_count)
      expect(sumBig((r) => r.daily_grant_credits)).toBe(BigInt(deploy?.daily_grant_credits ?? '0'))
      expect(sumBig((r) => r.credits_granted)).toBe(BigInt(deploy?.credits_granted ?? '0'))
      expect(sumBig((r) => r.overage_absorbed)).toBe(BigInt(deploy?.overage_absorbed ?? '0'))
      expect(sumInt((r) => r.text_completed)).toBe(deploy?.text_completed)
      expect(sumInt((r) => r.text_failed)).toBe(deploy?.text_failed)
      expect(sumInt((r) => r.text_aborted)).toBe(deploy?.text_aborted)
      expect(sumInt((r) => r.media_succeeded ?? 0)).toBe(deploy?.media_succeeded ?? 0)
      expect(sumInt((r) => r.media_failed ?? 0)).toBe(deploy?.media_failed ?? 0)
      expect(sumInt((r) => r.cohort_activated)).toBe(deploy?.cohort_activated)
      expect(sumInt((r) => r.cohort_paid)).toBe(deploy?.cohort_paid)
      expect(sumMoney(siteRows, 'revenue_one_time')).toEqual(deploy?.revenue_one_time)
      expect(sumMoney(siteRows, 'revenue_subscription')).toEqual(deploy?.revenue_subscription)
      expect(sumMoney(siteRows, 'refunds_one_time')).toEqual(deploy?.refunds_one_time)
      expect(sumMoney(siteRows, 'refunds_subscription')).toEqual(deploy?.refunds_subscription)
      expect(sumMoney(siteRows, 'mrr_by_currency')).toEqual(deploy?.mrr_by_currency)
    }

    // 核对具体分站归属：alpha 含跨天退款与超额、beta 含 EUR 收入与媒体成功、__unassigned__ 含 15 每日积分
    const [alphaD0] = await db.$client<MetricsRow[]>`
      select * from metrics_daily_site where day = ${day0} and site = 'alpha'`
    const [alphaD1] = await db.$client<MetricsRow[]>`
      select * from metrics_daily_site where day = ${day1} and site = 'alpha'`
    const [betaD0] = await db.$client<MetricsRow[]>`
      select * from metrics_daily_site where day = ${day0} and site = 'beta'`
    const [unassignedD0] = await db.$client<MetricsRow[]>`
      select * from metrics_daily_site where day = ${day0} and site = ${UNASSIGNED_SITE}`
    expect(alphaD0).toMatchObject({
      registrations: 1,
      total_users: 1,
      total_workspaces: 1,
      credits_consumed: '25',
      daily_grant_count: 1,
      daily_grant_credits: '40',
      overage_absorbed: '12',
      text_completed: 1,
      text_failed: 1,
      revenue_one_time: { USD: 1500 },
      cohort_activated: 1,
      cohort_paid: 1,
      metrics_version: METRICS_VERSION,
    })
    expect(alphaD1?.refunds_one_time).toEqual({ USD: 500 })
    expect(betaD0).toMatchObject({
      registrations: 1,
      total_users: 1,
      total_workspaces: 1,
      credits_granted: '100',
      text_completed: 2,
      media_succeeded: 1,
      revenue_one_time: { EUR: 3000 },
      cohort_activated: 1,
      cohort_paid: 1,
    })
    const [gammaD0] = await db.$client<MetricsRow[]>`
      select * from metrics_daily_site where day = ${day0} and site = 'gamma'`
    // gamma 成员在 beta 空间成功回复：文字回复归空间站 beta（text_completed=2），用户激活与留存归注册站 gamma
    expect(gammaD0).toMatchObject({
      registrations: 1,
      text_completed: 0,
      cohort_activated: 1,
    })
    expect(unassignedD0).toMatchObject({
      registrations: 1,
      daily_grant_count: 1,
      daily_grant_credits: '15',
      text_completed: 1,
    })

    // 留存：2009-05-04 同期群第 1 周 beta 与跨站在 beta 活跃的 gamma 均计入留存
    const cohorts = await db.$client<{ site: string; cohort_size: number; retained: number }[]>`
      select site, cohort_size, retained from metrics_cohort_weekly_site
      where cohort_week = ${day0} and week_offset = 1`
    expect([...cohorts].sort((a, b) => a.site.localeCompare(b.site))).toEqual(
      [
        { site: UNASSIGNED_SITE, cohort_size: 1, retained: 0 },
        { site: 'alpha', cohort_size: 1, retained: 0 },
        { site: 'beta', cohort_size: 1, retained: 1 },
        { site: 'gamma', cohort_size: 1, retained: 1 },
      ].sort((a, b) => a.site.localeCompare(b.site)),
    )
  })

  it('仅标记 alpha 账号为测试账号时只改变 alpha 摘要与重算，beta 摘要与数字完全不变', async () => {
    const [alphaBefore] = await db.$client<MetricsRow[]>`
      select * from metrics_daily_site where day = ${day0} and site = 'alpha'`
    const [betaBefore] = await db.$client<MetricsRow[]>`
      select * from metrics_daily_site where day = ${day0} and site = 'beta'`

    await db.$client`update "user" set test_account = true where id = ${userAlpha}`
    try {
      await runMetricsDailyRound(db, runDay, new Date(), { sites: ['alpha', 'beta', 'gamma'] })
      const [alphaAfter] = await db.$client<MetricsRow[]>`
        select * from metrics_daily_site where day = ${day0} and site = 'alpha'`
      const [betaAfter] = await db.$client<MetricsRow[]>`
        select * from metrics_daily_site where day = ${day0} and site = 'beta'`
      expect(alphaAfter?.population_digest).not.toBe(alphaBefore?.population_digest)
      expect(alphaAfter?.registrations).toBe(0)
      expect(betaAfter?.population_digest).toBe(betaBefore?.population_digest)
      expect(betaAfter?.registrations).toBe(1)
    } finally {
      await db.$client`update "user" set test_account = false where id = ${userAlpha}`
      await runMetricsDailyRound(db, runDay, new Date(), { sites: ['alpha', 'beta', 'gamma'] })
    }
  })

  it('未归属源行补标归站后重跑将 __unassigned__ 内容列与计数清零并补进新站，且无未归属数据时不新建行', async () => {
    const [alphaBefore] = await db.$client<MetricsRow[]>`
      select * from metrics_daily_site where day = ${day0} and site = 'alpha'`
    const [betaBefore] = await db.$client<MetricsRow[]>`
      select * from metrics_daily_site where day = ${day0} and site = 'beta'`
    await db.$client`update "user" set site = 'gamma' where id = ${userUnassigned}`
    await db.$client`update organization set site = 'gamma' where id = ${wsUnassigned}`
    try {
      await runMetricsDailyRound(db, runDay, new Date(), { sites: ['alpha', 'beta', 'gamma'] })
      const [unassignedAfter] = await db.$client<MetricsRow[]>`
        select * from metrics_daily_site where day = ${day0} and site = ${UNASSIGNED_SITE}`
      const [gammaAfter] = await db.$client<MetricsRow[]>`
        select * from metrics_daily_site where day = ${day0} and site = 'gamma'`
      const [alphaAfter] = await db.$client<MetricsRow[]>`
        select * from metrics_daily_site where day = ${day0} and site = 'alpha'`
      const [betaAfter] = await db.$client<MetricsRow[]>`
        select * from metrics_daily_site where day = ${day0} and site = 'beta'`
      expect(unassignedAfter?.registrations).toBe(0)
      expect(unassignedAfter?.daily_grant_count).toBe(0)
      // 内容列（text_completed）因站点归属摘要失效被正确清零并补进 gamma
      expect(unassignedAfter?.text_completed).toBe(0)
      expect(gammaAfter?.registrations).toBe(2)
      expect(gammaAfter?.daily_grant_credits).toBe('15')
      expect(gammaAfter?.text_completed).toBe(1)
      // 无关站点 alpha/beta 摘要不变
      expect(alphaAfter?.population_digest).toBe(alphaBefore?.population_digest)
      expect(betaAfter?.population_digest).toBe(betaBefore?.population_digest)

      // 在无任何未归属源数据的远古窗口运行，不生成任何 __unassigned__ 行（仅写已配置站点）
      await runMetricsDailyRound(db, emptyDay, new Date(), { sites: ['alpha', 'beta', 'gamma'] })
      const remaining = await db.$client`
        select * from metrics_daily_site where site = ${UNASSIGNED_SITE} and day >= '1970-01-01' and day <= '1970-07-01'`
      expect(remaining).toHaveLength(0)
      const emptySiteRows = await db.$client<{ site: string }[]>`
        select site from metrics_daily_site where day = ${emptyDay}`
      expect(emptySiteRows.map((r) => r.site).sort()).toEqual(['alpha', 'beta', 'gamma'])
    } finally {
      await db.$client`update "user" set site = null where id = ${userUnassigned}`
      await db.$client`update organization set site = null where id = ${wsUnassigned}`
      await runMetricsDailyRound(db, runDay, new Date(), { sites: ['alpha', 'beta', 'gamma'] })
    }
  })

  it('未归属测试账号空间里由已归站普通成员消耗 23 积分，也能被检出并建出 __unassigned__ 行对平部署全量', async () => {
    const migrator = createDb(env.HYPERDRIVE_MIGRATOR).$client
    // 先把原未归属用户/空间归到 gamma 并删掉历史 __unassigned__ 行，构造「只有测试账号拥有的未归属空间内普通成员消耗 23 积分」场景
    await db.$client`update "user" set site = 'gamma' where id = ${userUnassigned}`
    await db.$client`update organization set site = 'gamma' where id = ${wsUnassigned}`
    await db.$client`insert into organization (id, name, slug, is_personal, site, created_at)
      values (${wsUnassignedTestOwned}, 'UnassignedTestOwned', ${`ms-ut-${wsUnassignedTestOwned.slice(-8)}`}, false, null, ${t0})`
    await db.$client`insert into member (id, organization_id, user_id, role, created_at) values
      (${newId()}, ${wsUnassignedTestOwned}, ${userAlphaTest}, 'owner', ${t0}),
      (${newId()}, ${wsUnassignedTestOwned}, ${userAlpha}, 'member', ${t0})`
    await db.$client`insert into credit_ledger (id, workspace_id, user_id, type, ref_type, delta, created_at)
      values (${ledgerUnassignedTestOwned}, ${wsUnassignedTestOwned}, ${userAlpha}, 'consume', 'ai_message', -23, ${t0})`
    await migrator`delete from metrics_daily_site where site = ${UNASSIGNED_SITE} and day >= '2009-01-01' and day <= '2009-06-01'`
    await migrator`delete from metrics_cohort_weekly_site where site = ${UNASSIGNED_SITE} and cohort_week >= '2009-01-01' and cohort_week <= '2009-06-01'`
    try {
      await runMetricsDailyRound(db, runDay, new Date(), { sites: ['alpha', 'beta', 'gamma'] })
      const [deploy] = await db.$client<MetricsRow[]>`
        select * from metrics_daily where day = ${day0}`
      const [unassignedRow] = await db.$client<MetricsRow[]>`
        select * from metrics_daily_site where day = ${day0} and site = ${UNASSIGNED_SITE}`
      const allSiteRows = await db.$client<MetricsRow[]>`
        select * from metrics_daily_site where day = ${day0}`
      expect(unassignedRow).toBeDefined()
      expect(unassignedRow?.credits_consumed).toBe('23')
      expect(allSiteRows.reduce((acc, r) => acc + BigInt(r.credits_consumed), 0n)).toBe(
        BigInt(deploy?.credits_consumed ?? '0'),
      )
    } finally {
      await db.$client`delete from credit_ledger where id = ${ledgerUnassignedTestOwned}`
      await db.$client`delete from member where organization_id = ${wsUnassignedTestOwned}`
      await db.$client`delete from organization where id = ${wsUnassignedTestOwned}`
      await db.$client`update "user" set site = null where id = ${userUnassigned}`
      await db.$client`update organization set site = null where id = ${wsUnassigned}`
    }
  })

  it('分站周留存并发刷新受表锁保护，同站同日两事务同时执行无 40001', async () => {
    const alphaTarget = {
      siteKey: 'alpha',
      filter: { kind: 'site' as const, siteId: 'alpha' },
    }
    await expect(
      Promise.all([
        refreshCohortRetention(db, runDay, alphaTarget),
        refreshCohortRetention(db, runDay, alphaTarget),
      ]),
    ).resolves.toBeDefined()
    await expect(
      Promise.all([
        runMetricsDailyRound(db, runDay, new Date(), { sites: ['alpha', 'beta', 'gamma'] }),
        runMetricsDailyRound(db, runDay, new Date(), { sites: ['alpha', 'beta', 'gamma'] }),
      ]),
    ).resolves.toBeDefined()
  })

  it('摘要预聚合：populationDigestsBySite 与逐站 populationDigests 在含窗口前与窗口内跨站夹具上逐日完全一致', async () => {
    const knownSites = ['alpha', 'beta', 'gamma']
    // 共享测试库存在并行测试文件增删 site IS NULL 的历史用户/空间（1997–2007 <= 2009-05-18），
    // 在同一 repeatable read read only 事务快照内完成批量与逐站对拍，消除两次独立查询跨快照漂移。
    await db.$client.begin('isolation level repeatable read read only', async (txSql) => {
      // 从 day0 之前一天到 runDay，以及从 day1（夹带大量窗口前已注册用户/空间）到 runDay 两个窗口都对拍
      for (const [from, to] of [
        ['2009-05-03', runDay],
        [day1, runDay],
      ] as const) {
        const grouped = await populationDigestsBySite(txSql, from, to, knownSites, true)
        for (const siteId of knownSites) {
          const single = await populationDigests(txSql, from, to, { kind: 'site', siteId })
          expect(
            [...(grouped.get(siteId)?.entries() ?? [])],
            `${siteId}@${from}..${to}`,
          ).toEqual([...single.entries()])
        }
        const singleUnassigned = await populationDigests(txSql, from, to, {
          kind: 'unassigned',
          knownSites,
        })
        expect(
          [...(grouped.get(UNASSIGNED_SITE)?.entries() ?? [])],
          `unassigned@${from}..${to}`,
        ).toEqual([...singleUnassigned.entries()])
      }
    })
  })

  it('对账 SQL 回归：coalesce(d.day, ss.day) 检出仅有分站行的孤立差额，且按 active_sites 过滤已停用站点', async () => {
    const migrator = createDb(env.HYPERDRIVE_MIGRATOR).$client
    const orphanDay = '2009-05-25'
    const retiredDay = '2009-05-26'
    await db.$client`
      insert into metrics_daily_site (day, site, registrations, total_users, total_workspaces, paid_workspaces,
        mrr_by_currency, credits_consumed, overage_absorbed, overage_by_model,
        text_completed, text_failed, text_aborted, metrics_version, data_through)
      values
        (${orphanDay}, 'alpha', 5, 5, 1, 0, '{}'::jsonb, 0, 0, '{}'::jsonb, 0, 0, 0, ${METRICS_VERSION}, '2009-05-26T00:00:00Z'),
        (${retiredDay}, 'retired-site', 9, 9, 1, 0, '{}'::jsonb, 0, 0, '{}'::jsonb, 0, 0, 0, ${METRICS_VERSION}, '2009-05-27T00:00:00Z')`
    try {
      const diffs = await db.$client<
        { day: string; deploy_reg: number | null; sites_reg: string | null }[]
      >`
        with params as (
          select
            ${orphanDay}::date as since_day,
            ${retiredDay}::date as until_day,
            array['alpha', 'beta', 'gamma', ${UNASSIGNED_SITE}]::text[] as active_sites
        ),
        scoped_site as (
          select s.* from metrics_daily_site s cross join params p
          where s.day >= p.since_day and s.day <= p.until_day and s.site = any(p.active_sites)
        ),
        site_sum as (
          select s.day, sum(s.registrations)::bigint as registrations, sum(s.credits_consumed)::bigint as credits_consumed
          from scoped_site s group by s.day
        )
        select to_char(coalesce(d.day, ss.day), 'YYYY-MM-DD') as day,
          d.registrations as deploy_reg, ss.registrations as sites_reg
        from metrics_daily d
        full join site_sum ss on ss.day = d.day
        cross join params p
        where coalesce(d.day, ss.day) >= p.since_day and coalesce(d.day, ss.day) <= p.until_day
          and (d.registrations is distinct from ss.registrations or d.credits_consumed is distinct from ss.credits_consumed)
        order by coalesce(d.day, ss.day)`
      // 仅存在分站侧的孤立差额行必须被检出；已停用站点 retired-site 不应进入对账差额
      expect(diffs).toEqual([{ day: orphanDay, deploy_reg: null, sites_reg: '5' }])
    } finally {
      await migrator`delete from metrics_daily_site where day in (${orphanDay}, ${retiredDay})`
    }
  })
})

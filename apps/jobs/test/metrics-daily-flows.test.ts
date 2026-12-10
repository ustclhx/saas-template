// 每日汇总的新指标、漏斗、留存与补历史（admin-charts-console 任务 1.1、1.2）。
// 日期选在 1998–1999 年，避免与其他测试文件共用测试库时互相影响。
import { env } from 'cloudflare:workers'
import { createDb, METRICS_VERSION } from '@saas/db'
import { newId } from '@saas/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  backfillDailyMetrics,
  METRICS_BACKFILL_CAP,
  METRICS_RECOMPUTE_DAYS,
  runMetricsDailyRound,
} from '../src/cron/metrics-daily.ts'
import { runMetricsJsonbScenario } from './fixtures/metrics-jsonb.ts'

const db = createDb(env.HYPERDRIVE)
// D 是周日：所在 ISO 周从 03-22 开始，汇总截止 03-29 00:00
const D = '1999-03-28'
const at = (day: string, hour = 12) => `${day}T${String(hour).padStart(2, '0')}:00:00Z`
const users = { u1: newId(), u2: newId(), u3: newId(), u4: newId() }
const spaces = { w1: newId(), w2: newId(), w3: newId(), w4: newId() }
const planId = newId()
const prices = { usd: newId(), eur: newId() }
const subs = { s1: newId(), s2: newId(), s3: newId() }
const purchases = { p1: newId(), p5: newId() }
const payments = { p1: newId(), p2: newId(), p3: newId(), p4: newId(), p5: newId() }
const conversations = { c1: newId(), c3: newId(), agent: newId() }
const BACKFILL_END = '1998-06-30'
const backfillDays = Array.from({ length: 90 }, (_, index) =>
  new Date(Date.parse(`${BACKFILL_END}T00:00:00Z`) - (89 - index) * 86_400_000)
    .toISOString()
    .slice(0, 10),
)

beforeAll(async () => {
  const sql = db.$client
  const registered: [string, string][] = [
    [users.u1, at('1999-02-16')],
    [users.u2, at('1999-02-17')],
    [users.u3, at('1999-03-09')],
    [users.u4, at(D)],
  ]
  for (const [id, createdAt] of registered)
    await sql`insert into "user" (id,name,email,created_at) values (${id},'Flows',${`${id}@flows.test`},${createdAt})`
  const owners: [string, string][] = [
    [spaces.w1, users.u1],
    [spaces.w2, users.u2],
    [spaces.w3, users.u3],
    [spaces.w4, users.u4],
  ]
  for (const [space, owner] of owners) {
    await sql`insert into organization (id,name,slug,created_at) values (${space},'Flows',${space},${at('1999-01-01')})`
    await sql`insert into member (id,organization_id,user_id,role) values (${newId()},${space},${owner},'owner')`
  }
  await sql`insert into plan (id,key,name,type,credits,features) values (${planId},${planId},'Flows','subscription',100,'{}')`
  await sql`insert into plan_price (id,plan_id,provider,provider_price_id,interval,amount,currency) values (${prices.usd},${planId},'stripe',${prices.usd},'month',2000,'usd'), (${prices.eur},${planId},'stripe',${prices.eur},'month',3000,'eur')`
  for (const [id, space, price] of [
    [subs.s1, spaces.w1, prices.usd],
    [subs.s2, spaces.w2, prices.eur],
    [subs.s3, spaces.w3, prices.usd],
  ] as const)
    await sql`insert into subscription (id,workspace_id,plan_id,plan_price_id,provider,provider_subscription_id,status,current_period_start,current_period_end,last_event_at,created_at)
      values (${id},${space},${planId},${price},'stripe',${id},'canceled','1999-01-01','1999-02-01',${at('1999-01-01')},${at('1999-01-01')})`
  for (const [id, space, user] of [
    [purchases.p1, spaces.w4, users.u4],
    [purchases.p5, spaces.w1, users.u1],
  ] as const)
    await sql`insert into purchase (id,workspace_id,user_id,plan_id,plan_price_id,provider,provider_order_id,status,amount,currency)
      values (${id},${space},${user},${planId},${prices.usd},'stripe',${id},'paid',1000,'usd')`
  // P1 一次性 10.00、P2 首期订阅部分退款、P3 续费次日全额退款、P4 订阅调整、P5 两天前的一次性当日部分退款
  const rows: [
    string,
    string,
    string,
    string | null,
    string | null,
    number,
    string,
    number,
    string,
  ][] = [
    [payments.p1, spaces.w4, 'one_time', purchases.p1, null, 1000, 'usd', 0, at(D)],
    [payments.p2, spaces.w1, 'initial', null, subs.s1, 2000, 'usd', 500, at(D)],
    [payments.p3, spaces.w2, 'renewal', null, subs.s2, 3000, 'eur', 3000, at(D)],
    [payments.p4, spaces.w3, 'adjustment', null, subs.s3, 400, 'usd', 0, at(D)],
    [payments.p5, spaces.w1, 'one_time', purchases.p5, null, 700, 'usd', 200, at('1999-03-26')],
  ]
  for (const [id, space, kind, purchase, subscription, amount, currency, refunded, paidAt] of rows)
    await sql`insert into payment (id,workspace_id,provider,provider_payment_id,kind,purchase_id,subscription_id,amount,currency,refunded_amount,status,paid_at)
      values (${id},${space},'stripe',${id},${kind},${purchase},${subscription},${amount},${currency},${refunded},${refunded === 0 ? 'succeeded' : refunded === amount ? 'refunded' : 'partially_refunded'},${paidAt})`
  for (const [payment, space, amount, currency, createdAt] of [
    [payments.p2, spaces.w1, 500, 'usd', at(D)],
    [payments.p3, spaces.w2, 3000, 'eur', at('1999-03-29', 1)],
    [payments.p5, spaces.w1, 200, 'usd', at(D)],
  ] as const)
    await sql`insert into payment_refund (id,workspace_id,payment_id,provider,provider_refund_id,amount,currency,created_at)
      values (${newId()},${space},${payment},'stripe',${newId()},${amount},${currency},${createdAt})`
  // 发出积分：grant 与正向 adjust 计入；负向 adjust、消耗与次日记录排除
  for (const [type, delta, createdAt, user] of [
    ['grant', 100, at(D), null],
    ['adjust', 50, at(D), null],
    ['adjust', -30, at(D), null],
    ['consume', -20, at(D), null],
    ['grant', 999, at('1999-03-29', 1), null],
    ['consume', -5, at('1999-03-02'), users.u2],
  ] as const)
    await sql`insert into credit_ledger (id,workspace_id,user_id,type,delta,created_at) values (${newId()},${spaces.w1},${user},${type},${delta},${createdAt})`
  // 媒体任务：成功（3-16 创建、D 完成）、失败、取消（不计）、次日完成（不计）
  for (const [space, user, kind, status, createdAt, updatedAt] of [
    [spaces.w1, users.u1, 'image', 'succeeded', at('1999-03-16'), at(D)],
    [spaces.w2, users.u2, 'video', 'failed', at(D), at(D)],
    [spaces.w3, users.u3, 'image', 'canceled', at(D), at(D)],
    [spaces.w4, users.u4, 'image', 'succeeded', at('1999-03-29', 1), at('1999-03-29', 2)],
  ] as const)
    await sql`insert into ai_task (id,workspace_id,user_id,kind,model_key,pricing,status,input,provider,provider_request_key,deadline_at,created_at,updated_at)
      values (${newId()},${space},${user},${kind},'m','{}'::jsonb,${status},'{}'::jsonb,'p',${newId()},${at('1999-04-30')},${createdAt},${updatedAt})`
  await sql`insert into ai_conversation (id,workspace_id,user_id,model_key) values (${conversations.c1},${spaces.w1},${users.u1},'m'), (${conversations.c3},${spaces.w3},${users.u3},'m')`
  await sql`insert into ai_conversation (id,workspace_id,user_id,model_key,kind,agent_id) values (${conversations.agent},${spaces.w2},${users.u2},'m','agent','test')`
  for (const [conversation, space, role, status, createdAt] of [
    [conversations.c1, spaces.w1, 'user', 'completed', at('1999-02-23')],
    [conversations.c3, spaces.w3, 'assistant', 'completed', at('1999-03-10')],
    [conversations.c3, spaces.w3, 'user', 'completed', at(D)],
  ] as const)
    await sql`insert into ai_message (id,conversation_id,workspace_id,role,model_key,status,created_at,updated_at)
      values (${newId()},${conversation},${space},${role},'m',${status},${createdAt},${createdAt})`
  await sql`insert into ai_agent_turn (id,workspace_id,user_id,conversation_id,request_id,model_key,pricing,status,created_at,updated_at)
    values (${newId()},${spaces.w2},${users.u2},${conversations.agent},${newId()},'m','{}'::jsonb,'completed',${at('1999-03-17')},${at('1999-03-17')})`
  // 补历史：90 天旧版本行，MRR 与付费空间各不相同
  for (const [index, day] of backfillDays.entries())
    await sql`insert into metrics_daily (day,registrations,total_users,total_workspaces,paid_workspaces,mrr_by_currency,credits_consumed,overage_absorbed,overage_by_model,text_completed,text_failed,text_aborted,data_through)
      values (${day},0,0,0,${index},${JSON.stringify({ USD: index * 100 })}::jsonb,0,0,'{}'::jsonb,0,0,0,${at(day)})`
})

afterAll(async () => {
  const sql = createDb(env.HYPERDRIVE_MIGRATOR).$client
  const spaceIds = Object.values(spaces)
  await sql`delete from metrics_daily where (day >= '1998-12-28' and day <= ${D}) or day in ${sql(backfillDays)}`
  await sql`delete from metrics_cohort_weekly where cohort_week >= '1998-01-01' and cohort_week < '1999-04-01'`
  await sql`delete from ai_agent_turn where workspace_id in ${sql(spaceIds)}`
  await sql`delete from ai_message where workspace_id in ${sql(spaceIds)}`
  await sql`delete from ai_conversation where workspace_id in ${sql(spaceIds)}`
  await sql`delete from ai_task where workspace_id in ${sql(spaceIds)}`
  await sql`delete from credit_ledger where workspace_id in ${sql(spaceIds)}`
  await sql`delete from payment_refund where workspace_id in ${sql(spaceIds)}`
  await sql`delete from payment where workspace_id in ${sql(spaceIds)}`
  await sql`delete from purchase where workspace_id in ${sql(spaceIds)}`
  await sql`delete from subscription where workspace_id in ${sql(spaceIds)}`
  await sql`delete from plan_price where plan_id=${planId}`
  await sql`delete from plan where id=${planId}`
  await sql`delete from member where organization_id in ${sql(spaceIds)}`
  await sql`delete from organization where id in ${sql(spaceIds)}`
  await sql`delete from "user" where id in ${sql(Object.values(users))}`
})

const row = async (day: string) =>
  (await db.$client`select * from metrics_daily where day=${day}`)[0]
const cohortCells = () =>
  db.$client<{ cohort_week: string; week_offset: number; cohort_size: number; retained: number }[]>`
    select to_char(cohort_week, 'YYYY-MM-DD') as cohort_week, week_offset, cohort_size, retained
    from metrics_cohort_weekly where cohort_week >= '1999-01-01' and cohort_week < '1999-04-01'
      and cohort_size > 0 order by cohort_week, week_offset`

// 每轮汇总要整段重算最近 35 天，单个用例比默认 5 秒长
describe('每日汇总新指标', { timeout: 60_000 }, () => {
  it('收入按付款与退款时间分类、净实付付款人、发出积分、媒体成败、漏斗与留存；重跑结果相同', async () => {
    // 先补满缺行的历史天（第一个用户注册之后），再跑一轮完整汇总
    while ((await backfillDailyMetrics(db, D)) > 0);
    await runMetricsDailyRound(db, D)
    expect(await row(D)).toMatchObject({
      registrations: 1,
      revenue_one_time: { USD: 1000 },
      revenue_subscription: { USD: 2400, EUR: 3000 },
      refunds_one_time: { USD: 200 },
      refunds_subscription: { USD: 500 },
      // P3 已全额退款不算；u1 的 P2 部分退款仍算
      paying_users: 3,
      credits_granted: '150',
      media_succeeded: 1,
      media_failed: 1,
      metrics_version: METRICS_VERSION,
      // D 当天注册的 u4 只付过款
      cohort_activated: 0,
      cohort_paid: 1,
    })
    const funnel = await db.$client<{ day: string; a: number; p: number }[]>`
      select to_char(day,'YYYY-MM-DD') as day, cohort_activated as a, cohort_paid as p from metrics_daily
      where day in ('1999-02-16','1999-02-17','1999-03-09') order by day`
    // 各注册日：u1 有成功媒体任务且付过款；u2 只有 Agent 回合、付款已全额退；u3 有文字回复且付过款
    expect(funnel).toEqual([
      { day: '1999-02-16', a: 1, p: 1 },
      { day: '1999-02-17', a: 1, p: 0 },
      { day: '1999-03-09', a: 1, p: 1 },
    ])
    expect(await cohortCells()).toEqual([
      { cohort_week: '1999-02-15', week_offset: 1, cohort_size: 2, retained: 1 },
      { cohort_week: '1999-02-15', week_offset: 2, cohort_size: 2, retained: 1 },
      { cohort_week: '1999-02-15', week_offset: 3, cohort_size: 2, retained: 0 },
      { cohort_week: '1999-02-15', week_offset: 4, cohort_size: 2, retained: 2 },
      // 03-08 周：第 3、4 周尚未过完，不写行；03-22 周（含 D）全部留空
      { cohort_week: '1999-03-08', week_offset: 1, cohort_size: 1, retained: 0 },
      { cohort_week: '1999-03-08', week_offset: 2, cohort_size: 1, retained: 1 },
    ])
    const strip = (value: Record<string, unknown> | undefined) => {
      const { computed_at: _, ...rest } = value ?? {}
      return rest
    }
    const first = strip(await row(D))
    const cells = await cohortCells()
    await runMetricsDailyRound(db, D)
    expect(strip(await row(D))).toEqual(first)
    expect(await cohortCells()).toEqual(cells)
  })
})

// 每轮汇总要整段重算最近 35 天，单个用例比默认 5 秒长
describe('补历史', { timeout: 60_000 }, () => {
  it('时钟偏差过大时整轮不补', async () => {
    expect(await backfillDailyMetrics(db, BACKFILL_END, new Date(Date.now() + 10 * 60_000))).toBe(0)
  })

  it('90 天旧版本行分轮补齐（近 35 天每轮重算），MRR 与付费空间不变，第 4 轮不写', async () => {
    const before = await db.$client<{ day: string; mrr: unknown; paid: number }[]>`
      select to_char(day,'YYYY-MM-DD') as day, mrr_by_currency as mrr, paid_workspaces as paid
      from metrics_daily where day in ${db.$client(backfillDays.slice(0, -1))} order by day`
    const counts: number[] = []
    for (let round = 0; round < 3; round++)
      counts.push((await runMetricsDailyRound(db, BACKFILL_END)).backfilled)
    // 最近 35 天每轮整段重算，首次补齐只需补更早的 89 - 34 天
    expect(counts).toEqual([
      METRICS_BACKFILL_CAP,
      89 - (METRICS_RECOMPUTE_DAYS - 1) - METRICS_BACKFILL_CAP,
      0,
    ])
    const versions = await db.$client<{ v: number }[]>`
      select distinct metrics_version as v from metrics_daily where day in ${db.$client(backfillDays)}`
    expect(versions).toEqual([{ v: METRICS_VERSION }])
    const after = await db.$client`
      select to_char(day,'YYYY-MM-DD') as day, mrr_by_currency as mrr, paid_workspaces as paid
      from metrics_daily where day in ${db.$client(backfillDays.slice(0, -1))} order by day`
    expect(after).toEqual(before)
    expect((await runMetricsDailyRound(db, BACKFILL_END)).backfilled).toBe(0)
  })
})

// Workers（Hyperdrive）连接下的 jsonb 写入回归；Node 直连见 node-metrics-jsonb.integration.test.ts
it('已有旧行与缺行同批补算、常规重算遇已有行，jsonb 列都存为对象', { timeout: 60_000 }, () =>
  runMetricsJsonbScenario(db, createDb(env.HYPERDRIVE_MIGRATOR), 2090),
)

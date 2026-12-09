// 每日汇总的迟到账务、待对账退款、补缺行冲突、媒体完成时间与上期漏斗（#683 审查第 1 轮）。
// 日期选在 1997 年，避免与其他测试文件共用测试库时互相影响。
import { env } from 'cloudflare:workers'
import { createDb } from '@saas/db'
import { newId } from '@saas/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  backfillDailyMetrics,
  runMetricsDailyRound,
  summarizeDailyMetrics,
} from '../src/cron/metrics-daily.ts'

const db = createDb(env.HYPERDRIVE)
const sql = db.$client
const at = (day: string, hour = 12) => `${day}T${String(hour).padStart(2, '0')}:00:00Z`
const X = '1997-06-10'
const NEXT = '1997-06-11'
const LATER = '1997-06-12'
const OLD = '1997-02-10' // X 之前 120 天：90 天概况的上一段
const users = { buyer: newId(), early: newId(), media: newId() }
const spaces = { buyer: newId(), early: newId(), media: newId() }
const planId = newId()
const priceId = newId()
const purchases = { early: newId(), late: newId(), gap: newId() }

const row = async (day: string) => (await sql`select * from metrics_daily where day=${day}`)[0]

async function insertPayment(
  id: string,
  space: string,
  purchase: string,
  paidAt: string,
  refunded = 0,
) {
  await sql`insert into payment (id,workspace_id,provider,provider_payment_id,kind,purchase_id,amount,currency,refunded_amount,status,paid_at)
    values (${id},${space},'stripe',${id},'one_time',${purchase},1000,'usd',${refunded},${refunded === 0 ? 'succeeded' : refunded === 1000 ? 'refunded' : 'partially_refunded'},${paidAt})`
}

beforeAll(async () => {
  for (const [key, createdAt] of [
    ['buyer', at('1997-06-01')],
    ['early', at(OLD)],
    ['media', at('1997-06-01')],
  ] as const) {
    await sql`insert into "user" (id,name,email,created_at) values (${users[key]},'Late',${`${users[key]}@late.test`},${createdAt})`
    await sql`insert into organization (id,name,slug,created_at) values (${spaces[key]},'Late',${spaces[key]},${at('1997-01-01')})`
    await sql`insert into member (id,organization_id,user_id,role) values (${newId()},${spaces[key]},${users[key]},'owner')`
  }
  await sql`insert into plan (id,key,name,type,credits,features) values (${planId},${planId},'Late','one_time',100,'{}')`
  await sql`insert into plan_price (id,plan_id,provider,provider_price_id,interval,amount,currency) values (${priceId},${planId},'stripe',${priceId},'one_time',1000,'usd')`
  for (const [id, space, user] of [
    [purchases.early, spaces.early, users.early],
    [purchases.late, spaces.buyer, users.buyer],
    [purchases.gap, spaces.buyer, users.buyer],
  ] as const)
    await sql`insert into purchase (id,workspace_id,user_id,plan_id,plan_price_id,provider,provider_order_id,status,amount,currency)
      values (${id},${space},${user},${planId},${priceId},'stripe',${id},'paid',1000,'usd')`
  // 90 天概况上一段里的注册日：旧版本行，漏斗两列是迁移默认 0
  await sql`insert into metrics_daily (day,registrations,total_users,total_workspaces,paid_workspaces,mrr_by_currency,credits_consumed,overage_absorbed,overage_by_model,text_completed,text_failed,text_aborted,data_through)
    values (${OLD},1,1,1,0,'{}'::jsonb,0,0,'{}'::jsonb,0,0,0,${at(OLD)})`
  // 该注册日的用户 115 天后才付款
  await insertPayment(newId(), spaces.early, purchases.early, at('1997-06-05'))
})

afterAll(async () => {
  const admin = createDb(env.HYPERDRIVE_MIGRATOR).$client
  const spaceIds = Object.values(spaces)
  await admin`delete from metrics_daily where day >= '1996-01-01' and day < '1998-01-01'`
  await admin`delete from metrics_cohort_weekly where cohort_week >= '1996-01-01' and cohort_week < '1998-01-01'`
  await admin`delete from ai_task where workspace_id in ${admin(spaceIds)}`
  await admin`delete from payment_refund where workspace_id in ${admin(spaceIds)}`
  await admin`delete from payment where workspace_id in ${admin(spaceIds)}`
  await admin`delete from purchase where workspace_id in ${admin(spaceIds)}`
  await admin`delete from plan_price where plan_id=${planId}`
  await admin`delete from plan where id=${planId}`
  await admin`delete from member where organization_id in ${admin(spaceIds)}`
  await admin`delete from organization where id in ${admin(spaceIds)}`
  await admin`delete from "user" where id in ${admin(Object.values(users))}`
})

describe('迟到账务与退款', () => {
  it('付款日汇总后才入库的付款与之后的退款，下一轮重算原付款日', async () => {
    await runMetricsDailyRound(db, X)
    while ((await backfillDailyMetrics(db, X)) > 0);
    expect(await row(X)).toMatchObject({ revenue_one_time: {}, paying_users: 0 })

    // 支付回调迟到：付款时间是 X，入库在 X 汇总之后
    const late = newId()
    await insertPayment(late, spaces.buyer, purchases.late, at(X, 20))
    await runMetricsDailyRound(db, NEXT)
    expect(await row(X)).toMatchObject({ revenue_one_time: { USD: 1000 }, paying_users: 1 })

    // 之后全额退款：明细按退款时间记在 LATER，原付款日的付款人数随之归零
    await sql`insert into payment_refund (id,workspace_id,payment_id,provider,provider_refund_id,amount,currency,created_at)
      values (${newId()},${spaces.buyer},${late},'stripe',${newId()},1000,'usd',${at(LATER)})`
    await sql`update payment set refunded_amount=1000,status='refunded',updated_at=now() where id=${late}`
    await runMetricsDailyRound(db, LATER)
    expect(await row(X)).toMatchObject({
      revenue_one_time: { USD: 1000 },
      refunds_one_time: {},
      paying_users: 0,
    })
    expect(await row(LATER)).toMatchObject({ refunds_one_time: { USD: 1000 } })
    // 已算进来的付款不会每轮重复触发
    expect(await backfillDailyMetrics(db, LATER)).toBe(0)
  })

  it('累计已退先于退款明细到达时差额记在原付款日，明细到达后改按明细时间，不重复扣', async () => {
    const day = '1997-07-01'
    const refundDay = '1997-07-03'
    const gap = newId()
    // 对账路径：付款快照已带全额退款，明细还没入库
    await insertPayment(gap, spaces.buyer, purchases.gap, at(day), 1000)
    await runMetricsDailyRound(db, day)
    expect(await row(day)).toMatchObject({
      revenue_one_time: { USD: 1000 },
      refunds_one_time: { USD: 1000 },
      paying_users: 0,
    })
    // 明细随后到达：退款时间在 refundDay
    await sql`insert into payment_refund (id,workspace_id,payment_id,provider,provider_refund_id,amount,currency,created_at)
      values (${newId()},${spaces.buyer},${gap},'stripe',${newId()},1000,'usd',${at(refundDay)})`
    await sql`update payment set updated_at=now() where id=${gap}`
    await runMetricsDailyRound(db, refundDay)
    expect(await row(day)).toMatchObject({ refunds_one_time: {} })
    expect(await row(refundDay)).toMatchObject({ refunds_one_time: { USD: 1000 } })
  })
})

describe('补缺行与正常汇总并发', () => {
  it('补缺行遇到已写入的行时只补新列，保留快照与汇总时间', async () => {
    const day = '1997-08-01'
    await sql`insert into metrics_daily (day,registrations,total_users,total_workspaces,paid_workspaces,mrr_by_currency,credits_consumed,overage_absorbed,overage_by_model,text_completed,text_failed,text_aborted,data_through,computed_at)
      values (${day},0,5,3,2,${JSON.stringify({ USD: 4000 })}::jsonb,0,0,'{}'::jsonb,0,0,0,${at(day)},${at(day, 23)})`
    await summarizeDailyMetrics(db, day, { snapshot: false })
    const saved = await row(day)
    expect(saved).toMatchObject({
      paid_workspaces: 2,
      mrr_by_currency: { USD: 4000 },
      total_users: 5,
      metrics_version: 2,
    })
    expect(new Date(saved?.computed_at).toISOString()).toBe(new Date(at(day, 23)).toISOString())
  })
})

describe('上期漏斗与媒体完成时间', () => {
  it('120 天前注册、较晚才付款的用户计入该注册日的付费人数', async () => {
    // 前面各轮汇总日（06-10 至 07-03）都在 OLD 之后 180 天内
    expect(await row(OLD)).toMatchObject({ cohort_paid: 1, metrics_version: 1 })
  })

  it('媒体成败按完成时间归日，终态后改过的任务不挪日', async () => {
    const day = '1997-09-01'
    await sql`insert into ai_task (id,workspace_id,user_id,kind,model_key,pricing,status,input,provider,provider_request_key,deadline_at,created_at,updated_at,finished_at)
      values (${newId()},${spaces.media},${users.media},'image','m','{}'::jsonb,'succeeded','{}'::jsonb,'p',${newId()},${at('1997-12-31')},${at(day, 1)},${at('1997-09-03')},${at(day, 2)})`
    await runMetricsDailyRound(db, day)
    expect(await row(day)).toMatchObject({ media_succeeded: 1 })
    await runMetricsDailyRound(db, '1997-09-03')
    expect(await row('1997-09-03')).toMatchObject({ media_succeeded: 0 })
  })
})

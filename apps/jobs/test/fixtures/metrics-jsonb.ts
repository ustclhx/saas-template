// 每日汇总写 jsonb 列与批量更新（jsonb_to_recordset）的回归场景，Workers 与 Node、createDb 与裸客户端共用。
// 用远期年份：不改动库里最早注册时间，其他用例的补缺窗口不受影响。
import { type Database, METRICS_VERSION } from '@saas/db'
import { newId } from '@saas/shared'
import { expect } from 'vitest'
import { backfillDailyMetrics, recomputeRecentFlows } from '../../src/cron/metrics-daily.ts'

const JSONB_COLUMNS = [
  'mrr_by_currency',
  'overage_by_model',
  'revenue_one_time',
  'revenue_subscription',
  'refunds_one_time',
  'refunds_subscription',
] as const

export async function runMetricsJsonbScenario(db: Database, migrator: Database, year: number) {
  const sql = db.$client
  const day = (md: string) => `${year}-${md}`
  const old = day('06-10')
  const missing = day('06-11')
  const userId = newId()
  const planId = newId()
  const priceId = newId()
  const purchaseId = newId()
  const types = async (days: string[]) =>
    sql<
      { day: string; version: number; granted: string; money: string | null; types: string }[]
    >`select to_char(day,'YYYY-MM-DD') as day, metrics_version as version, credits_granted::text as granted,
        concat_ws('/', revenue_one_time->>'USD', refunds_one_time->>'USD') as money,
        concat_ws(',', ${sql.unsafe(JSONB_COLUMNS.map((column) => `jsonb_typeof(${column})`).join(','))}) as types
      from metrics_daily where day in ${sql(days)} order by day`
  try {
    // 个人空间 ID 即用户 ID；两天各发 10、20 积分
    await sql`insert into "user" (id,name,email,created_at) values (${userId},'Jsonb',${`${userId}@jsonb.test`},${`${day('06-01')}T00:00:00Z`})`
    await sql`insert into organization (id,name,slug,is_personal,created_at) values (${userId},'Jsonb',${userId},true,${`${day('06-01')}T00:00:00Z`})`
    for (const [delta, at] of [
      [10, `${old}T12:00:00Z`],
      [20, `${missing}T12:00:00Z`],
    ] as const)
      await sql`insert into credit_ledger (id,workspace_id,type,delta,ref_type,ref_id,created_at)
        values (${newId()},${userId},'grant',${delta},'signup',${newId()},${at})`
    // 两天各收 1000、当天各退 200
    await sql`insert into plan (id,key,name,type,credits,features) values (${planId},${planId},'Jsonb','one_time',100,'{}'::jsonb)`
    await sql`insert into plan_price (id,plan_id,provider,provider_price_id,interval,amount,currency)
      values (${priceId},${planId},'stripe',${priceId},'one_time',1000,'usd')`
    await sql`insert into purchase (id,workspace_id,user_id,plan_id,plan_price_id,provider,provider_order_id,status,amount,currency)
      values (${purchaseId},${userId},${userId},${planId},${priceId},'stripe',${purchaseId},'paid',1000,'usd')`
    for (const paidAt of [`${old}T12:00:00Z`, `${missing}T12:00:00Z`]) {
      const paymentId = newId()
      await sql`insert into payment (id,workspace_id,provider,provider_payment_id,kind,purchase_id,amount,currency,refunded_amount,status,paid_at,updated_at)
        values (${paymentId},${userId},'stripe',${paymentId},'one_time',${purchaseId},1000,'usd',200,'partially_refunded',${paidAt},${paidAt})`
      await sql`insert into payment_refund (id,workspace_id,payment_id,provider,provider_refund_id,amount,currency,created_at)
        values (${newId()},${userId},${paymentId},'stripe',${newId()},200,'usd',${paidAt})`
    }
    // 已有的第 2 版旧行，与缺行同一批补算
    await sql`insert into metrics_daily (day,registrations,total_users,total_workspaces,paid_workspaces,mrr_by_currency,
        credits_consumed,overage_absorbed,overage_by_model,text_completed,text_failed,text_aborted,credits_granted,
        metrics_version,data_through)
      values (${old},0,0,0,7,'{}'::jsonb,0,0,'{}'::jsonb,0,0,0,999,${METRICS_VERSION - 1},${`${old}T23:59:59Z`})`

    while ((await backfillDailyMetrics(db, day('06-12'))) > 0);
    const object = JSONB_COLUMNS.map(() => 'object').join(',')
    const expected = [
      { day: old, version: METRICS_VERSION, granted: '10', money: '1000/200', types: object },
      { day: missing, version: METRICS_VERSION, granted: '20', money: '1000/200', types: object },
    ]
    expect(await types([old, missing])).toEqual(expected)

    // 常规 35 天重算遇到已有行：先把两行改坏，确认批量更新写回，并与汇总日写入一起提交
    await sql`update metrics_daily set credits_granted=999, revenue_one_time='{}'::jsonb, refunds_one_time='{}'::jsonb
      where day in ${sql([old, missing])}`
    expect(await recomputeRecentFlows(db, day('07-10'))).toBeGreaterThan(0)
    expect(await types([old, missing])).toEqual(expected)
    const recent = await types([day('06-12'), day('07-10')])
    expect(recent).toHaveLength(2)
    for (const row of recent) expect(row).toMatchObject({ version: METRICS_VERSION, types: object })
    const [kept] = await sql<
      { paid: number }[]
    >`select paid_workspaces as paid from metrics_daily where day=${old}`
    expect(kept?.paid).toBe(7)
  } finally {
    const m = migrator.$client
    await m`delete from metrics_daily where day >= ${day('01-01')} and day <= ${day('12-31')}`
    await m`delete from payment_refund where workspace_id=${userId}`
    await m`delete from payment where workspace_id=${userId}`
    await m`delete from purchase where id=${purchaseId}`
    await m`delete from plan_price where id=${priceId}`
    await m`delete from plan where id=${planId}`
    await m`delete from credit_ledger where workspace_id=${userId}`
    await m`delete from organization where id=${userId}`
    await m`delete from "user" where id=${userId}`
  }
}

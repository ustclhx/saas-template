// 后台概况数据与待处理计数（admin-charts-console 任务 1.3、1.4）。日期选在 2003 年与 1970 年，
// 与共用测试库的其他用例错开；`now` 固定，区间锚定到 2003-06-29（周日）。
import { newId } from '@saas/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readAdminDashboard, readAdminPending } from '../src/features/admin/dashboard.ts'
import type { WebPluginRegistration } from '../src/features/plugins/contract.ts'
import { templateConfig } from '../src/server/template-config.ts'
import { createAdminTestDb } from './admin-test-resources.ts'

const db = createAdminTestDb()
const now = new Date('2003-06-30T05:00:00Z')
const DAY = 86_400_000
const days = Array.from({ length: 21 }, (_, index) =>
  new Date(Date.parse('2003-06-09T00:00:00Z') + index * DAY).toISOString().slice(0, 10),
)
const userId = newId()
const workspaceId = newId()
const planId = newId()
const priceId = newId()
const purchaseId = newId()

beforeAll(async () => {
  const sql = db.$client
  for (const day of days) {
    const money = (value: Record<string, number>) => JSON.stringify(value)
    await sql`insert into metrics_daily (day,registrations,total_users,total_workspaces,paid_workspaces,mrr_by_currency,credits_consumed,overage_absorbed,overage_by_model,text_completed,text_failed,text_aborted,media_succeeded,media_failed,revenue_one_time,revenue_subscription,refunds_one_time,refunds_subscription,credits_granted,cohort_activated,cohort_paid,metrics_version,data_through)
      values (${day},1,10,5,1,${money({ USD: 999 })}::jsonb,10,1,${money({ m: 1 })}::jsonb,2,1,0,${day === '2003-06-29' ? null : 1},0,
        ${money(day === '2003-06-23' ? { USD: 1000 } : {})}::jsonb,
        ${money(day === '2003-06-25' ? { EUR: 500 } : {})}::jsonb,'{}'::jsonb,
        ${money(day === '2003-06-24' ? { USD: 200 } : {})}::jsonb,5,1,${day === '2003-06-29' ? 1 : 0},2,
        ${new Date(Date.parse(`${day}T00:00:00Z`) + DAY).toISOString()})`
  }
  await sql`insert into metrics_cohort_weekly (cohort_week,week_offset,cohort_size,retained,data_through) values ('2003-06-09',1,7,2,${now.toISOString()}), ('2003-06-09',2,7,0,${now.toISOString()})`
  // 付款人数现算：06-24 一笔净实付的一次性购买
  await sql`insert into "user" (id,name,email) values (${userId},'Dashboard',${`${userId}@dashboard.test`})`
  await sql`insert into organization (id,name,slug) values (${workspaceId},'Dashboard',${workspaceId})`
  await sql`insert into plan (id,key,name,type,credits,features) values (${planId},${planId},'Dashboard','credit_pack',1,'{}')`
  await sql`insert into plan_price (id,plan_id,provider,provider_price_id,amount,currency) values (${priceId},${planId},'stripe',${priceId},1000,'USD')`
  await sql`insert into purchase (id,workspace_id,user_id,plan_id,plan_price_id,provider,provider_order_id,status,amount,currency) values (${purchaseId},${workspaceId},${userId},${planId},${priceId},'stripe',${purchaseId},'paid',1000,'USD')`
  await sql`insert into payment (id,workspace_id,provider,provider_payment_id,purchase_id,kind,amount,currency,paid_at) values (${newId()},${workspaceId},'stripe',${newId()},${purchaseId},'one_time',1000,'USD','2003-06-24T10:00:00Z')`
})

afterAll(async () => {
  const sql = createAdminTestDb('migrator').$client
  await sql`delete from metrics_daily where day in ${sql(days)}`
  await sql`delete from metrics_cohort_weekly where cohort_week = '2003-06-09'`
  await sql`delete from payment where workspace_id=${workspaceId}`
  await sql`delete from purchase where id=${purchaseId}`
  await sql`delete from plan_price where id=${priceId}`
  await sql`delete from plan where id=${planId}`
  await sql`delete from organization where id=${workspaceId}`
  await sql`delete from "user" where id=${userId}`
})

describe('readAdminDashboard', () => {
  it('7 天：按天的数字、较上期、多币种收入、漏斗与留存', async () => {
    const data = await readAdminDashboard(db, { range: 7 }, now)
    expect(data).toMatchObject({
      range: 7,
      bucket: 'day',
      from: '2003-06-23',
      to: '2003-06-29',
      dataThrough: '2003-06-30T00:00:00.000Z',
      funnel: { registered: 7, activated: 7, paid: 1 },
      mrr: { USD: 999 },
      overage: { total: 7, byModel: { m: 7 } },
    })
    expect(data.series).toHaveLength(7)
    expect(data.series[0]).toMatchObject({ start: '2003-06-23', end: '2003-06-23' })
    expect(data.kpis.registrations).toEqual({
      value: 7,
      previous: 7,
      delta: 0,
      spark: [1, 1, 1, 1, 1, 1, 1],
    })
    // 收入扣退款、按币种分开；上期为 0 时不算涨跌
    expect(data.kpis.revenue).toMatchObject({
      value: { USD: 800, EUR: 500 },
      previous: {},
      delta: null,
    })
    expect(data.kpis.revenue.spark).toEqual([1000, -200, 0, 0, 0, 0, 0])
    expect(data.kpis.payingUsers).toMatchObject({ value: 1, previous: 0, delta: null })
    expect(data.kpis.payingUsers.spark).toEqual([0, 1, 0, 0, 0, 0, 0])
    expect(data.kpis.paidConversion).toMatchObject({ value: 1 / 7, previous: 0, delta: null })
    expect(data.series.at(-1)).toMatchObject({ generationsSucceeded: 2, generationsFailed: 1 })
    expect(data.series[0]).toMatchObject({ generationsSucceeded: 3, creditsGranted: 5 })
    expect(data.retention).toEqual([
      { cohortWeek: '2003-06-02', size: 0, weeks: [null, null, null, null] },
      { cohortWeek: '2003-06-09', size: 7, weeks: [2 / 7, 0, null, null] },
      { cohortWeek: '2003-06-16', size: 7, weeks: [null, null, null, null] },
      { cohortWeek: '2003-06-23', size: 7, weeks: [null, null, null, null] },
    ])
  })

  it('30 天按天、90 天按自然周合并且首尾不满一周取实际起止，比率先合并再除', async () => {
    const month = await readAdminDashboard(db, { range: 30 }, now)
    expect(month).toMatchObject({ bucket: 'day', from: '2003-05-31' })
    expect(month.series).toHaveLength(30)
    expect(month.kpis.registrations).toMatchObject({ value: 21, previous: 0, delta: null })
    const quarter = await readAdminDashboard(db, { range: 90 }, now)
    expect(quarter).toMatchObject({ bucket: 'week', from: '2003-04-01', to: '2003-06-29' })
    expect(quarter.series).toHaveLength(13)
    expect(quarter.series[0]).toMatchObject({ start: '2003-04-01', end: '2003-04-06' })
    expect(quarter.series.at(-1)).toMatchObject({
      start: '2003-06-23',
      end: '2003-06-29',
      registrations: 7,
    })
    expect(quarter.kpis.paidConversion.spark.at(-1)).toBe(1 / 7)
    expect(quarter.kpis.payingUsers.spark.at(-1)).toBe(1)
  })

  it('没有任何汇总时全部为 0 或空，不抛错', async () => {
    const empty = await readAdminDashboard(db, {}, new Date('1970-03-01T00:00:00Z'))
    expect(empty).toMatchObject({
      range: 30,
      dataThrough: null,
      funnel: { registered: 0, activated: 0, paid: 0 },
      mrr: {},
      overage: { total: 0, byModel: {} },
    })
    expect(empty.kpis.revenue).toMatchObject({ value: {}, delta: null })
    expect(empty.kpis.paidConversion).toMatchObject({ value: null, previous: null, delta: null })
    expect(empty.series).toHaveLength(30)
    expect(empty.retention.every((row) => row.weeks.every((week) => week === null))).toBe(true)
  })
})

describe('readAdminPending', () => {
  const plugin = (entry: WebPluginRegistration['entry']): WebPluginRegistration => ({
    id: 'fixture',
    entry,
  })
  const decl = { label: () => 'x', to: '/admin/audit' as const }

  it('某项计数失败时只该项为 null，不可见的项不出现', async () => {
    const items = await readAdminPending(db, [
      plugin({
        adminPending: [
          { ...decl, id: 'ok', count: async () => 3 },
          {
            ...decl,
            id: 'broken',
            count: async () => {
              throw new Error('boom')
            },
          },
          { ...decl, id: 'hidden', visible: () => false, count: async () => 1 },
        ],
      }),
    ])
    expect(items.map(({ id, count }) => ({ id, count }))).toEqual([
      ...(templateConfig.billing.enabled ? [{ id: 'refunds', count: expect.any(Number) }] : []),
      { id: 'ok', count: 3 },
      { id: 'broken', count: null },
    ])
  })

  it('没有插件声明时只有核心项', async () => {
    expect((await readAdminPending(db, [])).map((item) => item.id)).toEqual(
      templateConfig.billing.enabled ? ['refunds'] : [],
    )
  })
})

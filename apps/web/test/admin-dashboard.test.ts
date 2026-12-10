// 后台概况数据与待处理计数（admin-charts-console 任务 1.3、1.4）。日期选在 2003 年与 1970 年，
// 与共用测试库的其他用例错开；`now` 固定，区间锚定到 2003-06-29（周日）。
import { METRICS_VERSION } from '@saas/db'
import { newId } from '@saas/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readAdminDashboard, readAdminPending } from '../src/features/admin/dashboard.server.ts'
import type { WebPluginRegistration } from '../src/features/plugins/contract.ts'
import { templateConfig } from '../src/server/template-config.ts'
import { createAdminTestDb } from './admin-test-resources.ts'
import { markMetricsVerified } from './metrics-verified.ts'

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
const lateId = newId()

async function insertDay(day: string) {
  const sql = db.$client
  const money = (value: Record<string, number>) => JSON.stringify(value)
  await sql`insert into metrics_daily (day,registrations,total_users,total_workspaces,paid_workspaces,mrr_by_currency,credits_consumed,overage_absorbed,overage_by_model,text_completed,text_failed,text_aborted,media_succeeded,media_failed,revenue_one_time,revenue_subscription,refunds_one_time,refunds_subscription,credits_granted,cohort_activated,cohort_paid,metrics_version,data_through,funnel_through)
      values (${day},1,10,5,1,${money({ USD: 999 })}::jsonb,10,1,${money({ m: 1 })}::jsonb,2,1,0,${day === '2003-06-29' ? null : 1},0,
        ${money(day === '2003-06-23' ? { USD: 1000 } : {})}::jsonb,
        ${money(day === '2003-06-25' ? { EUR: 500 } : {})}::jsonb,
        ${money(day === '2003-06-26' ? { GBP: 300 } : {})}::jsonb,
        ${money(day === '2003-06-24' ? { USD: 200 } : {})}::jsonb,5,1,${day === '2003-06-29' ? 1 : 0},${METRICS_VERSION},
        ${new Date(Date.parse(`${day}T00:00:00Z`) + DAY).toISOString()},${now.toISOString()})`
  await markMetricsVerified(sql, [day])
}

beforeAll(async () => {
  const sql = db.$client
  for (const day of days) await insertDay(day)
  // 06-09 周只算到第 2 周；05-26 周第 1–4 周都已过完，逐日汇总里没有那一周的行（补历史中）
  await sql`insert into metrics_cohort_weekly (cohort_week,week_offset,cohort_size,retained,data_through) values
    ('2003-06-09',1,7,2,${now.toISOString()}), ('2003-06-09',2,7,0,${now.toISOString()}),
    ('2003-05-26',1,4,2,${now.toISOString()}), ('2003-05-26',2,4,1,${now.toISOString()}),
    ('2003-05-26',3,4,1,${now.toISOString()}), ('2003-05-26',4,4,2,${now.toISOString()})`
  // 付款人数现算：06-24 一笔净实付的一次性购买
  // 首个用户在汇总首日注册：这天以后缺行不能当成上线前的 0
  await sql`insert into "user" (id,name,email,created_at) values (${userId},'Dashboard',${`${userId}@dashboard.test`},'2003-06-09T01:00:00Z')`
  await sql`insert into organization (id,name,slug) values (${workspaceId},'Dashboard',${workspaceId})`
  await sql`insert into plan (id,key,name,type,credits,features) values (${planId},${planId},'Dashboard','credit_pack',1,'{}')`
  await sql`insert into plan_price (id,plan_id,provider,provider_price_id,amount,currency) values (${priceId},${planId},'stripe',${priceId},1000,'USD')`
  await sql`insert into purchase (id,workspace_id,user_id,plan_id,plan_price_id,provider,provider_order_id,status,amount,currency) values (${purchaseId},${workspaceId},${userId},${planId},${priceId},'stripe',${purchaseId},'paid',1000,'USD')`
  await sql`insert into payment (id,workspace_id,provider,provider_payment_id,purchase_id,kind,amount,currency,paid_at) values (${newId()},${workspaceId},'stripe',${newId()},${purchaseId},'one_time',1000,'USD','2003-06-24T10:00:00Z')`
})

afterAll(async () => {
  const sql = createAdminTestDb('migrator').$client
  await sql`delete from metrics_daily where day in ${sql(days)}`
  await sql`delete from metrics_cohort_weekly where cohort_week in ('2003-06-09','2003-05-26')`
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
    // 退款按原付款类型拆开，收入图先从对应的段扣
    expect(data.series[1]).toMatchObject({ refundsOneTime: {}, refundsSubscription: { USD: 200 } })
    expect(data.series[3]).toMatchObject({ refundsOneTime: { GBP: 300 }, refundsSubscription: {} })
    expect(data.kpis.registrations).toEqual({
      value: 7,
      previous: 7,
      delta: 0,
      spark: [1, 1, 1, 1, 1, 1, 1],
    })
    // 收入扣退款、按币种分别给出涨跌与走势，只有退款的币种也列出；上期为 0 时不算涨跌
    expect(data.kpis.revenue).toEqual({
      value: { USD: 800, EUR: 500, GBP: -300 },
      previous: {},
      delta: { EUR: null, GBP: null, USD: null },
      spark: {
        EUR: [0, 0, 500, 0, 0, 0, 0],
        GBP: [0, 0, 0, -300, 0, 0, 0],
        USD: [1000, -200, 0, 0, 0, 0, 0],
      },
    })
    expect(data.kpis.payingUsers).toMatchObject({ value: 1, previous: 0, delta: null })
    expect(data.kpis.payingUsers.spark).toEqual([0, 1, 0, 0, 0, 0, 0])
    expect(data.kpis.paidConversion).toMatchObject({ value: 1 / 7, previous: 0, delta: null })
    expect(data.series.at(-1)).toMatchObject({ generationsSucceeded: 2, generationsFailed: 1 })
    expect(data.series[0]).toMatchObject({ generationsSucceeded: 3, creditsGranted: 5 })
    // 最近 4 个已过完第 1 周的注册周：最早一行第 4 周有值；人数取留存表的同期群人数
    expect(data.retention).toEqual([
      { cohortWeek: '2003-05-26', size: 4, weeks: [0.5, 0.25, 0.25, 0.5] },
      { cohortWeek: '2003-06-02', size: 0, weeks: [null, null, null, null] },
      { cohortWeek: '2003-06-09', size: 7, weeks: [2 / 7, 0, null, null] },
      { cohortWeek: '2003-06-16', size: 7, weeks: [null, null, null, null] },
    ])
  })

  it('30 天按天、90 天按自然周合并且首尾不满一周取实际起止，比率先合并再除', async () => {
    const month = await readAdminDashboard(db, { range: 30 }, now)
    expect(month).toMatchObject({ bucket: 'day', from: '2003-05-31' })
    expect(month.series).toHaveLength(30)
    // 按天的每一天都完整（数据只到最新汇总日，已过完的 UTC 自然日）
    expect(month.series.every((row) => row.days === 1 && !row.partial)).toBe(true)
    expect(month.kpis.registrations).toMatchObject({ value: 21, previous: 0, delta: null })
    const quarter = await readAdminDashboard(db, { range: 90 }, now)
    expect(quarter).toMatchObject({ bucket: 'week', from: '2003-04-01', to: '2003-06-29' })
    expect(quarter.series).toHaveLength(13)
    // 区间从周二开始：首周只含 6 天，标为不完整
    expect(quarter.series[0]).toMatchObject({
      start: '2003-04-01',
      end: '2003-04-06',
      days: 6,
      partial: true,
    })
    expect(quarter.series.slice(1).every((row) => row.days === 7 && !row.partial)).toBe(true)
    expect(quarter.series.at(-1)).toMatchObject({
      start: '2003-06-23',
      end: '2003-06-29',
      registrations: 7,
    })
    expect(quarter.kpis.paidConversion.spark.at(-1)).toBe(1 / 7)
    expect(quarter.kpis.payingUsers.spark.at(-1)).toBe(1)
  })

  it('上期有缺行时上期付费转化与各项较上期为 null，不拿不全的数比', async () => {
    const sql = createAdminTestDb('migrator').$client
    await sql`delete from metrics_daily where day = '2003-06-20'`
    try {
      const data = await readAdminDashboard(db, { range: 7 }, now)
      expect(data.kpis.paidConversion).toMatchObject({ value: 1 / 7, previous: null, delta: null })
      expect(data.kpis.registrations).toMatchObject({ value: 7, previous: 6, delta: null })
      expect(data.kpis.creditsConsumed.delta).toBeNull()
    } finally {
      await insertDay('2003-06-20')
    }
  })

  it('有旧口径（没剔除测试账号与管理员）的行时各项都不算较上期', async () => {
    const sql = createAdminTestDb('migrator').$client
    await sql`update metrics_daily set metrics_version = 3 where day = '2003-06-17'`
    try {
      const data = await readAdminDashboard(db, { range: 7 }, now)
      expect(data.kpis.revenue.delta).toEqual({ EUR: null, GBP: null, USD: null })
      expect(data.kpis.registrations).toMatchObject({ value: 7, previous: 7, delta: null })
      expect(data.kpis.creditsConsumed.delta).toBeNull()
      expect(data.kpis.paidConversion.delta).toBeNull()
    } finally {
      await sql`update metrics_daily set metrics_version = ${METRICS_VERSION} where day = '2003-06-17'`
    }
  })

  it('漏斗还没刷新过的段（完成标记为空）转化为缺值，不显示 0%', async () => {
    const sql = createAdminTestDb('migrator').$client
    await sql`update metrics_daily set funnel_through = null where day = '2003-06-18'`
    try {
      const data = await readAdminDashboard(db, { range: 7 }, now)
      expect(data.kpis.paidConversion).toMatchObject({ value: 1 / 7, previous: null, delta: null })
      await sql`update metrics_daily set funnel_through = null where day = '2003-06-27'`
      const stale = await readAdminDashboard(db, { range: 7 }, now)
      expect(stale.kpis.paidConversion.value).toBeNull()
      // 漏斗后两步与付费转化同一口径：未核实时为缺值
      expect(stale.funnel).toEqual({ registered: 7, activated: null, paid: null })
    } finally {
      await sql`update metrics_daily set funnel_through = ${now.toISOString()} where day in ('2003-06-18','2003-06-27')`
      await markMetricsVerified(sql, days)
    }
  })

  it('本期缺一天时本期与上期付费转化都为缺值', async () => {
    const sql = createAdminTestDb('migrator').$client
    await sql`delete from metrics_daily where day = '2003-06-27'`
    try {
      const data = await readAdminDashboard(db, { range: 7 }, now)
      expect(data.kpis.paidConversion).toMatchObject({ value: null, previous: null, delta: null })
    } finally {
      await insertDay('2003-06-27')
    }
  })

  it('漏斗完成标记的截止时间不一致时转化为缺值', async () => {
    const sql = createAdminTestDb('migrator').$client
    const earlier = new Date(now.getTime() - DAY).toISOString()
    await sql`update metrics_daily set funnel_through = ${earlier} where day = '2003-06-18'`
    await markMetricsVerified(sql, ['2003-06-18'])
    try {
      const data = await readAdminDashboard(db, { range: 7 }, now)
      expect(data.kpis.paidConversion).toMatchObject({ value: 1 / 7, previous: null, delta: null })
      await sql`update metrics_daily set funnel_through = ${earlier} where day = '2003-06-27'`
      await markMetricsVerified(sql, ['2003-06-27'])
      expect((await readAdminDashboard(db, { range: 7 }, now)).kpis.paidConversion.value).toBeNull()
    } finally {
      await sql`update metrics_daily set funnel_through = ${now.toISOString()} where day in ('2003-06-18','2003-06-27')`
      await markMetricsVerified(sql, days)
    }
  })

  it('名单变了还没重算时，较上期、漏斗、付费转化与走势都是缺值，数字照常显示', async () => {
    const sql = createAdminTestDb('migrator').$client
    // 本期第二天起才注册的账号被标记：只有 06-24 以后的行口径过期
    await sql`insert into "user" (id,name,email,test_account,created_at) values (${lateId},'Late',${`${lateId}@dashboard.test`},true,'2003-06-24T01:00:00Z')`
    try {
      const data = await readAdminDashboard(db, { range: 7 }, now)
      expect(data.kpis.registrations).toMatchObject({ value: 7, previous: 7, delta: null })
      expect(data.kpis.creditsConsumed.delta).toBeNull()
      expect(data.kpis.paidConversion).toEqual({
        value: null,
        previous: null,
        delta: null,
        spark: [0, null, null, null, null, null, null],
      })
      expect(data.funnel).toEqual({ registered: 7, activated: null, paid: null })
      // 按新名单重算、重新核实后恢复
      await markMetricsVerified(sql, days)
      expect((await readAdminDashboard(db, { range: 7 }, now)).kpis.registrations.delta).toBe(0)
    } finally {
      await sql`delete from "user" where id=${lateId}`
      await markMetricsVerified(sql, days)
    }
  })

  it('首条汇总以前、首个用户注册以后缺的天不当成上线前的 0：较上期（含付款人数、付费转化）为缺值，本期漏斗照常', async () => {
    const sql = createAdminTestDb('migrator').$client
    const early = newId()
    const gone = days.filter((day) => day <= '2003-06-16')
    await sql`insert into "user" (id,name,email,created_at) values (${early},'Early',${`${early}@dashboard.test`},'2003-06-01T01:00:00Z')`
    await sql`delete from metrics_daily where day in ${sql(gone)}`
    try {
      // 06-17 以前的汇总都删了，上期 06-16 缺行；首个用户 06-01 已注册，这天不能按 0 算
      const data = await readAdminDashboard(db, { range: 7 }, now)
      expect(data.kpis.registrations.delta).toBeNull()
      expect(data.kpis.payingUsers.delta).toBeNull()
      expect(data.kpis.paidConversion.previous).toBeNull()
      // 缺的只是上一段，本期每天都核实过
      expect(data.kpis.paidConversion.value).not.toBeNull()
      expect(data.funnel).toEqual({ registered: 7, activated: 7, paid: 1 })
    } finally {
      for (const day of gone) await insertDay(day)
      await sql`delete from "user" where id=${early}`
      await markMetricsVerified(sql, days)
    }
  })

  it('付款人数的涨跌与其他数字同一完整性条件：本期有一天没按当前名单算过时为空', async () => {
    const sql = createAdminTestDb('migrator').$client
    await sql`update metrics_daily set population_digest = null where day = '2003-06-27'`
    try {
      const data = await readAdminDashboard(db, { range: 7 }, now)
      expect(data.kpis.payingUsers.delta).toBeNull()
      expect(data.kpis.registrations.delta).toBeNull()
    } finally {
      await markMetricsVerified(sql, days)
    }
  })

  it('核实后漏斗数字又被别的写入改过（截止时间相同），按缺值处理', async () => {
    const sql = createAdminTestDb('migrator').$client
    await sql`update metrics_daily set cohort_activated = 2 where day = '2003-06-27'`
    try {
      const data = await readAdminDashboard(db, { range: 7 }, now)
      expect(data.funnel).toEqual({ registered: 7, activated: null, paid: null })
      expect(data.kpis.registrations.delta).toBe(0)
    } finally {
      await sql`update metrics_daily set cohort_activated = 1 where day = '2003-06-27'`
    }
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
    expect(empty.kpis.revenue).toEqual({ value: {}, previous: {}, delta: {}, spark: {} })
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
  const decl = { label: 'admin_pending_refunds' as const, order: 50, to: '/admin/audit' as const }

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

  it('按 order 排列（设计稿：退款待审、投诉待处理、作品待审核、待本人确认），与插件注册先后无关', async () => {
    const items = await readAdminPending(db, [
      plugin({ adminPending: [{ ...decl, id: 'late', order: 40, count: async () => 0 }] }),
      plugin({ adminPending: [{ ...decl, id: 'early', order: 20, count: async () => 0 }] }),
    ])
    expect(items.map((item) => item.id)).toEqual([
      ...(templateConfig.billing.enabled ? ['refunds'] : []),
      'early',
      'late',
    ])
  })

  it('没有插件声明时只有核心项', async () => {
    expect((await readAdminPending(db, [])).map((item) => item.id)).toEqual(
      templateConfig.billing.enabled ? ['refunds'] : [],
    )
  })
})

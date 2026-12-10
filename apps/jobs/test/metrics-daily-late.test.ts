// 每日汇总的迟到账务、无明细退款、跨提交顺序、非 UTC 会话、同日冲突、媒体完成时间与上期漏斗
// （#683 审查第 1–3 轮）。日期选在 1997 年，避免与其他测试文件共用测试库时互相影响。
// 整个文件用北京时间会话：日期上下界须在代码里按 UTC 零点构造，不能依赖会话时区。
import { env } from 'cloudflare:workers'
import { createDb, METRICS_VERSION } from '@saas/db'
import { newId } from '@saas/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  backfillDailyMetrics,
  METRICS_RECOMPUTE_DAYS,
  recomputeRecentFlows,
  runMetricsDailyRound,
  summarizeDailyMetrics,
} from '../src/cron/metrics-daily.ts'

const db = createDb(env.HYPERDRIVE, { connection: { TimeZone: 'Asia/Shanghai' } })
const sql = db.$client
const at = (day: string, hour = 12) => `${day}T${String(hour).padStart(2, '0')}:00:00Z`
const X = '1997-06-10'
const NEXT = '1997-06-11'
const LATER = '1997-06-12'
const OLD = '1997-02-10' // X 之前 120 天：90 天概况的上一段注册日
const users = { buyer: newId(), early: newId(), media: newId() }
const spaces = { buyer: newId(), early: newId(), media: newId() }
const planId = newId()
const priceId = newId()
const purchases = {
  early: newId(),
  late: newId(),
  gap: newId(),
  edge: newId(),
  racing: newId(),
  between: newId(),
  retry: newId(),
}

const row = async (day: string) => (await sql`select * from metrics_daily where day=${day}`)[0]

async function insertPayment(
  id: string,
  space: string,
  purchase: string,
  paidAt: string,
  options: { refunded?: number; updatedAt?: string; client?: typeof sql } = {},
) {
  const refunded = options.refunded ?? 0
  const client = options.client ?? sql
  await client`insert into payment (id,workspace_id,provider,provider_payment_id,kind,purchase_id,amount,currency,refunded_amount,status,paid_at,updated_at)
    values (${id},${space},'stripe',${id},'one_time',${purchase},1000,'usd',${refunded},${refunded === 0 ? 'succeeded' : refunded === 1000 ? 'refunded' : 'partially_refunded'},${paidAt},${options.updatedAt ?? paidAt})`
}

/**
 * 包一层数据库：整段重算读完当期付款那条查询后先执行 `between`，模拟别的连接在两条查询之间
 * 提交写入。
 */
function pauseAfterRevenue(between: () => Promise<void>) {
  const wrapTx = (tx: typeof sql) =>
    new Proxy(tx, {
      apply(target, self, args) {
        const query = Reflect.apply(target, self, args)
        const text = Array.isArray(args[0]) ? args[0].join('') : ''
        if (!text.includes('where p.paid_at >=')) return query
        return Promise.resolve(query).then(async (result) => {
          await between()
          return result
        })
      },
    })
  const client = new Proxy(sql, {
    get(target, key, receiver) {
      if (key !== 'begin') return Reflect.get(target, key, receiver)
      return (mode: string, run: (tx: typeof sql) => Promise<unknown>) =>
        target.begin(mode, (tx) => run(wrapTx(tx as unknown as typeof sql)))
    },
  })
  const wrapped = Object.assign(Object.create(db), { $client: client }) as typeof db
  return { db: wrapped }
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
  for (const [key, space, user] of [
    ['early', spaces.early, users.early],
    ['late', spaces.buyer, users.buyer],
    ['gap', spaces.buyer, users.buyer],
    ['edge', spaces.buyer, users.buyer],
    ['racing', spaces.buyer, users.buyer],
    ['between', spaces.buyer, users.buyer],
    ['retry', spaces.buyer, users.buyer],
  ] as const)
    await sql`insert into purchase (id,workspace_id,user_id,plan_id,plan_price_id,provider,provider_order_id,status,amount,currency)
      values (${purchases[key]},${space},${user},${planId},${priceId},'stripe',${purchases[key]},'paid',1000,'usd')`
  // 90 天概况上一段里的注册日：旧版本行，漏斗两列是迁移默认 0、从没刷新过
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
  await db.close()
})

// 每轮汇总要整段重算最近 35 天，单个用例比默认 5 秒长
describe('最近 35 天整段重算', { timeout: 60_000 }, () => {
  it('付款日汇总后才入库的付款与之后的退款，下一轮重算原付款日；重跑结果相同', async () => {
    await runMetricsDailyRound(db, X)
    while ((await backfillDailyMetrics(db, X)) > 0);
    expect(await row(X)).toMatchObject({ revenue_one_time: {}, paying_users: 0 })

    // 支付回调迟到：付款时间是 X，入库在 X 汇总之后
    const late = newId()
    await insertPayment(late, spaces.buyer, purchases.late, at(X, 20))
    expect((await runMetricsDailyRound(db, NEXT)).recomputed).toBe(METRICS_RECOMPUTE_DAYS)
    expect(await row(X)).toMatchObject({ revenue_one_time: { USD: 1000 }, paying_users: 1 })

    // 之后全额退款：明细按退款时间记在 LATER，原付款日的付款人数随之归零
    await sql`insert into payment_refund (id,workspace_id,payment_id,provider,provider_refund_id,amount,currency,created_at)
      values (${newId()},${spaces.buyer},${late},'stripe',${newId()},1000,'usd',${at(LATER)})`
    await sql`update payment set refunded_amount=1000,status='refunded',updated_at=${at(LATER)} where id=${late}`
    await runMetricsDailyRound(db, LATER)
    expect(await row(X)).toMatchObject({
      revenue_one_time: { USD: 1000 },
      refunds_one_time: {},
      paying_users: 0,
    })
    expect(await row(LATER)).toMatchObject({ refunds_one_time: { USD: 1000 } })
    const strip = (value: Record<string, unknown> | undefined) => {
      const { computed_at: _, funnel_through: __, ...rest } = value ?? {}
      return rest
    }
    const before = [strip(await row(X)), strip(await row(LATER))]
    await runMetricsDailyRound(db, LATER)
    expect([strip(await row(X)), strip(await row(LATER))]).toEqual(before)
  })

  it('没有退款明细的差额记在付款更新那天，明细到达后改按明细时间，合计只扣一次', async () => {
    const day = '1997-07-01'
    const reconciled = '1997-07-02'
    const refundDay = '1997-07-04'
    const gap = newId()
    // 对账路径：07-02 才得知全额退款，明细还没入库
    await insertPayment(gap, spaces.buyer, purchases.gap, at(day), {
      refunded: 1000,
      updatedAt: at(reconciled),
    })
    await runMetricsDailyRound(db, reconciled)
    expect(await row(day)).toMatchObject({ revenue_one_time: { USD: 1000 }, paying_users: 0 })
    expect(await row(reconciled)).toMatchObject({ refunds_one_time: { USD: 1000 } })
    // 明细在 07-04 到达，付款随之更新
    await sql`insert into payment_refund (id,workspace_id,payment_id,provider,provider_refund_id,amount,currency,created_at)
      values (${newId()},${spaces.buyer},${gap},'stripe',${newId()},1000,'usd',${at(refundDay)})`
    await sql`update payment set updated_at=${at(refundDay)} where id=${gap}`
    await runMetricsDailyRound(db, refundDay)
    expect(await row(reconciled)).toMatchObject({ refunds_one_time: {} })
    expect(await row(refundDay)).toMatchObject({ refunds_one_time: { USD: 1000 } })
  })

  it('非 UTC 会话下 23:00 UTC 的付款计在当天 UTC 日', async () => {
    const day = '1997-07-10'
    await insertPayment(newId(), spaces.buyer, purchases.edge, at(day, 23))
    await runMetricsDailyRound(db, '1997-07-11')
    expect(await row(day)).toMatchObject({ revenue_one_time: { USD: 1000 } })
    expect(await row('1997-07-11')).toMatchObject({ revenue_one_time: {} })
  })

  it('汇总取样时还没提交的付款，提交后下一天的汇总补上', async () => {
    const day = '1997-07-20'
    const other = createDb(env.HYPERDRIVE)
    let commit: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      commit = resolve
    })
    let inserted: () => void = () => {}
    const ready = new Promise<void>((resolve) => {
      inserted = resolve
    })
    const payment = other.$client.begin(async (tx) => {
      await insertPayment(newId(), spaces.buyer, purchases.racing, at(day, 10), {
        client: tx as unknown as typeof sql,
      })
      inserted()
      await gate
    })
    await ready
    await runMetricsDailyRound(db, day)
    expect(await row(day)).toMatchObject({ revenue_one_time: {} })
    commit()
    await payment
    await other.close()
    await runMetricsDailyRound(db, '1997-07-21')
    expect(await row(day)).toMatchObject({ revenue_one_time: { USD: 1000 }, paying_users: 1 })
  })

  it('同一天的付款在整段重算的两条查询之间提交：收入与付款人数都按同一快照，不会一个有一个没有', async () => {
    const day = '1997-12-05'
    const summary = '1997-12-06'
    await recomputeRecentFlows(db, summary)
    const other = createDb(env.HYPERDRIVE)
    const paused = pauseAfterRevenue(async () => {
      await insertPayment(newId(), spaces.buyer, purchases.between, at(day, 10), {
        client: other.$client,
      })
    })
    await recomputeRecentFlows(paused.db, summary)
    await other.close()
    expect(await row(day)).toMatchObject({ revenue_one_time: {}, paying_users: 0 })
    await recomputeRecentFlows(db, summary)
    expect(await row(day)).toMatchObject({ revenue_one_time: { USD: 1000 }, paying_users: 1 })
  })

  it('整段重算进行中别的连接改窗口里的行：等重算提交后才执行，两边结果都保留', async () => {
    const day = '1997-12-15'
    const summary = '1997-12-16'
    await recomputeRecentFlows(db, summary)
    await insertPayment(newId(), spaces.buyer, purchases.retry, at(day, 10))
    const other = createDb(env.HYPERDRIVE)
    let writer: Promise<unknown> = Promise.resolve()
    let finishedDuringRecompute = true
    const paused = pauseAfterRevenue(async () => {
      let done = false
      writer = other.$client`update metrics_daily set total_users=42 where day=${day}`.then(() => {
        done = true
      })
      await new Promise((resolve) => setTimeout(resolve, 200))
      finishedDuringRecompute = done
    })
    expect(await recomputeRecentFlows(paused.db, summary)).toBe(METRICS_RECOMPUTE_DAYS)
    await writer
    await other.close()
    expect(finishedDuringRecompute).toBe(false)
    expect(await row(day)).toMatchObject({
      total_users: 42,
      revenue_one_time: { USD: 1000 },
      paying_users: 1,
    })
  })
})

// 每轮汇总要整段重算最近 35 天，单个用例比默认 5 秒长
describe('补缺行与正常汇总同日', { timeout: 60_000 }, () => {
  it('补缺行遇到已写入的行时只写可重算列，保留快照与汇总时间', async () => {
    const day = '1997-08-01'
    await sql`insert into metrics_daily (day,registrations,total_users,total_workspaces,paid_workspaces,mrr_by_currency,credits_consumed,overage_absorbed,overage_by_model,text_completed,text_failed,text_aborted,data_through,computed_at)
      values (${day},0,99999,3,2,${JSON.stringify({ USD: 4000 })}::jsonb,0,0,'{}'::jsonb,0,0,0,${at(day)},${at(day, 23)})`
    await summarizeDailyMetrics(db, day, { snapshot: false })
    const saved = await row(day)
    // 快照保留；用户总数等可重算列按历史重算（exclude-test-accounts-from-metrics 决策 4）
    expect(saved).toMatchObject({
      paid_workspaces: 2,
      mrr_by_currency: { USD: 4000 },
      metrics_version: METRICS_VERSION,
    })
    expect(saved?.total_users).not.toBe(99999)
    expect(new Date(saved?.computed_at).toISOString()).toBe(new Date(at(day, 23)).toISOString())
  })

  it('正常汇总在补缺行取样后才提交同日的行，补缺行不报错、只写可重算列', async () => {
    const day = '1997-08-05'
    const other = createDb(env.HYPERDRIVE)
    let commit: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      commit = resolve
    })
    let inserted: () => void = () => {}
    const ready = new Promise<void>((resolve) => {
      inserted = resolve
    })
    const normal = other.$client.begin(async (tx) => {
      await tx`insert into metrics_daily (day,registrations,total_users,total_workspaces,paid_workspaces,mrr_by_currency,credits_consumed,overage_absorbed,overage_by_model,text_completed,text_failed,text_aborted,data_through)
        values (${day},0,7,3,1,${JSON.stringify({ USD: 900 })}::jsonb,0,0,'{}'::jsonb,0,0,0,${at(day)})`
      inserted()
      await gate
    })
    await ready
    // 补缺行锁表时等未提交的同日行提交，之后按冲突只更新新列
    const backfill = summarizeDailyMetrics(db, day, { snapshot: false })
    await new Promise((resolve) => setTimeout(resolve, 200))
    commit()
    await normal
    await other.close()
    await backfill
    expect(await row(day)).toMatchObject({
      paid_workspaces: 1,
      mrr_by_currency: { USD: 900 },
      metrics_version: METRICS_VERSION,
    })
  })
})

// 每轮汇总要整段重算最近 35 天，单个用例比默认 5 秒长
describe('上期漏斗与媒体完成时间', { timeout: 60_000 }, () => {
  it('120 天前注册、较晚才付款的用户计入该注册日，刷新后记下完成标记', async () => {
    // 前面各轮汇总日（06-10 至 07-21）都在 OLD 之后 180 天内
    const old = await row(OLD)
    expect(old).toMatchObject({ cohort_paid: 1, metrics_version: 1 })
    expect(old?.funnel_through).not.toBeNull()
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

// 同一汇总日两轮重叠（重试或手动补跑）：整段重算与漏斗刷新曾互等行锁而死锁（#683 审查第 4 轮）
describe('同一汇总日两轮重叠', { timeout: 60_000 }, () => {
  it('两轮完整入口并发都成功，结果与再跑一轮相同', async () => {
    const day = '1997-12-28'
    // 先补完历史，三轮之间只剩重算与漏斗，不受每轮 31 天的补历史进度影响
    while ((await backfillDailyMetrics(db, day)) > 0);
    const other = createDb(env.HYPERDRIVE)
    const window = async () =>
      (
        await sql`select * from metrics_daily where day > ${'1997-09-01'} and day <= ${day} order by day`
      ).map(({ computed_at: _, ...rest }) => rest)
    try {
      const results = await Promise.allSettled([
        runMetricsDailyRound(db, day),
        runMetricsDailyRound(other, day),
      ])
      expect(results.map((result) => result.status)).toEqual(['fulfilled', 'fulfilled'])
    } finally {
      await other.close()
    }
    const overlapped = await window()
    expect(overlapped.find((value) => value.day === day)?.funnel_through).not.toBeNull()
    await runMetricsDailyRound(db, day)
    expect(await window()).toEqual(overlapped)
  })
})

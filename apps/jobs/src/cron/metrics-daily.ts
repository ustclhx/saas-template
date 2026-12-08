import {
  countPayingUsers,
  type Database,
  METRICS_VERSION,
  netPayers,
  probeBulkJob,
  type MetricsSql as Sql,
} from '@saas/db'
import type { DatabaseAccess } from '@saas/platform'
import { checkBulkJobTime } from '@saas/shared/bulk-job'
import { log } from '@saas/shared/log'
import { WORKSPACE_CLEANUP_CRON } from './workspace-cleanup.ts'

/**
 * 与每日空间清理共用 UTC 03:00 触发器汇总前一日（Cloudflare 免费版每账号最多 5 个 Cron 触发器，
 * 不再单独占用一个）；两项任务互不影响，见 src/index.ts。
 */
export const METRICS_DAILY_CRON = WORKSPACE_CLEANUP_CRON

/** 每轮最多补算的历史天数（admin-charts-console 决策 2）；补满近 90 天即停 */
export const METRICS_BACKFILL_CAP = 31
/** 漏斗刷新与历史补算覆盖的天数（含汇总日） */
export const METRICS_WINDOW_DAYS = 90
/** 每轮重算留存的注册周数；每个注册周算第 1–4 周 */
export const METRICS_COHORT_WEEKS = 12

const DAY_MS = 86_400_000
const isoDay = (date: Date) => date.toISOString().slice(0, 10)
const addDays = (day: string, days: number) =>
  isoDay(new Date(Date.parse(`${day}T00:00:00.000Z`) + days * DAY_MS))

function dayBounds(day: string) {
  const start = new Date(`${day}T00:00:00.000Z`)
  if (!Number.isFinite(start.getTime()) || isoDay(start) !== day)
    throw new Error('Invalid metrics day')
  return { start, end: new Date(start.getTime() + DAY_MS) }
}

type Money = Record<string, number>
const money = (rows: { currency: string; amount: number }[]) =>
  Object.fromEntries(rows.map((row) => [row.currency, row.amount])) as Money

/**
 * 当日流量类指标（决策 1 口径）：毛收入按付款时间、退款按退款时间并按原付款类型归类，
 * 付款人数、发出积分与媒体任务。与快照类指标（MRR、付费空间）分开，补历史时只写这些列。
 */
async function flowMetrics(sql: Sql, start: Date, end: Date) {
  const from = start.toISOString()
  const to = end.toISOString()
  const revenue = await sql<{ currency: string; oneTime: boolean; amount: number }[]>`
    select upper(currency) as currency, kind = 'one_time' as "oneTime", sum(amount)::float8 as amount
    from payment where paid_at >= ${from} and paid_at < ${to} group by 1, 2`
  const refunds = await sql<{ currency: string; oneTime: boolean; amount: number }[]>`
    select upper(r.currency) as currency, p.kind = 'one_time' as "oneTime", sum(r.amount)::float8 as amount
    from payment_refund r join payment p on p.id = r.payment_id
    where r.created_at >= ${from} and r.created_at < ${to} group by 1, 2`
  const [granted] = await sql<{ credits: number }[]>`
    select coalesce(sum(delta), 0)::float8 as credits from credit_ledger
    where type in ('grant', 'adjust') and delta > 0 and created_at >= ${from} and created_at < ${to}`
  // ai_task 的 updated_at 是进入终态的时间（与文字消息口径一致）；取消的任务不计成败。
  const [media] = await sql<{ succeeded: number; failed: number }[]>`
    select count(*) filter (where status = 'succeeded')::int as succeeded,
      count(*) filter (where status = 'failed')::int as failed
    from ai_task where status in ('succeeded', 'failed')
      and updated_at >= ${from} and updated_at < ${to}`
  return {
    revenueOneTime: money(revenue.filter((row) => row.oneTime)),
    revenueSubscription: money(revenue.filter((row) => !row.oneTime)),
    refundsOneTime: money(refunds.filter((row) => row.oneTime)),
    refundsSubscription: money(refunds.filter((row) => !row.oneTime)),
    payingUsers: await countPayingUsers(sql, start, end),
    creditsGranted: granted?.credits ?? 0,
    mediaSucceeded: media?.succeeded ?? 0,
    mediaFailed: media?.failed ?? 0,
  }
}

type Flows = Awaited<ReturnType<typeof flowMetrics>>

/**
 * 汇总一天并覆盖写；重复运行不会累计。订阅为运行时观察到的日末有效状态。
 * `snapshot: false` 用于补算没有行的历史天：MRR 与付费空间无法回溯，记为空与 0。
 */
export async function summarizeDailyMetrics(
  db: Database,
  day: string,
  options: { snapshot?: boolean } = {},
) {
  const { start, end } = dayBounds(day)
  const snapshot = options.snapshot ?? true
  return db.$client.begin('isolation level repeatable read', async (sql) => {
    // 跨空间汇总仅在 jobs 执行；所有日期均为 UTC，日末存量与当日增量分开。
    const [users] = await sql<{ registrations: number; total: number }[]>`
      select count(*) filter (where created_at >= ${start.toISOString()})::int as registrations,
        count(*)::int as total from "user" where created_at < ${end.toISOString()}`
    const [spaces] = await sql<{ total: number }[]>`
      select count(*)::int as total from organization where created_at < ${end.toISOString()}
        and (deleted_at is null or deleted_at >= ${end.toISOString()})`
    const paid = snapshot
      ? await sql<{ currency: string; mrr: number; workspace_id: string }[]>`
      select upper(p.currency) as currency, s.workspace_id,
        sum(p.amount::numeric / case when p.interval='year' then 12 else 1 end)::float8 as mrr
      from subscription s join plan_price p on p.id=s.plan_price_id
      join organization o on o.id=s.workspace_id
      where s.created_at < ${end.toISOString()} and p.amount>0 and p.interval in ('month','year')
        and s.status in ('active','canceled','expired')
        and s.current_period_start < ${end.toISOString()} and s.current_period_end >= ${end.toISOString()}
        and (o.deleted_at is null or o.deleted_at >= ${end.toISOString()})
      group by upper(p.currency), s.workspace_id`
      : []
    const mrr: Record<string, number> = {}
    for (const row of paid) mrr[row.currency] = (mrr[row.currency] ?? 0) + row.mrr
    const [credits] = await sql<{ consumed: number }[]>`
      select coalesce(-sum(delta),0)::int as consumed from credit_ledger
      where type='consume' and created_at >= ${start.toISOString()} and created_at < ${end.toISOString()}`
    const [daily] = await sql<{ count: number; credits: number }[]>`
      select count(*)::int as count, coalesce(sum(delta),0)::float8 as credits from credit_ledger
      where type='grant' and ref_type='daily'
        and created_at >= ${start.toISOString()} and created_at < ${end.toISOString()}`
    // hold 的 updated_at 是结算时间；无消息的媒体 hold 归入 unknown，P4 可扩展关联。
    const overage = await sql<{ model: string; amount: number }[]>`
      select coalesce(m.model_key,'unknown') as model, sum(h.overage_absorbed)::int as amount
      from credit_hold h left join ai_message m on h.ref_type='ai_message' and m.id=h.ref_id
      where h.status='captured' and h.updated_at >= ${start.toISOString()}
        and h.updated_at < ${end.toISOString()} and h.overage_absorbed>0
      group by coalesce(m.model_key,'unknown')`
    const byModel = Object.fromEntries(overage.map((row) => [row.model, row.amount]))
    const absorbed = overage.reduce((total, row) => total + row.amount, 0)
    const [text] = await sql<{ completed: number; failed: number; aborted: number }[]>`
      select count(*) filter (where status='completed')::int as completed,
        count(*) filter (where status='failed')::int as failed,
        count(*) filter (where status='aborted')::int as aborted
      from ai_message where role='assistant' and status in ('completed','failed','aborted')
        and updated_at >= ${start.toISOString()} and updated_at < ${end.toISOString()}`
    const flows = await flowMetrics(sql, start, end)
    const [result] = await sql`
      insert into metrics_daily (day,registrations,total_users,total_workspaces,paid_workspaces,
        mrr_by_currency,credits_consumed,daily_grant_count,daily_grant_credits,overage_absorbed,overage_by_model,
        text_completed,text_failed,text_aborted,media_succeeded,media_failed,revenue_one_time,
        revenue_subscription,refunds_one_time,refunds_subscription,paying_users,credits_granted,
        metrics_version,data_through,computed_at)
      values (${day},${users?.registrations ?? 0},${users?.total ?? 0},${spaces?.total ?? 0},
        ${new Set(paid.map((row) => row.workspace_id)).size},${JSON.stringify(mrr)}::jsonb,${credits?.consumed ?? 0},
        ${daily?.count ?? 0},${daily?.credits ?? 0},${absorbed},${JSON.stringify(byModel)}::jsonb,${text?.completed ?? 0},${text?.failed ?? 0},${text?.aborted ?? 0},
        ${flows.mediaSucceeded},${flows.mediaFailed},${JSON.stringify(flows.revenueOneTime)}::jsonb,
        ${JSON.stringify(flows.revenueSubscription)}::jsonb,${JSON.stringify(flows.refundsOneTime)}::jsonb,
        ${JSON.stringify(flows.refundsSubscription)}::jsonb,${flows.payingUsers},${flows.creditsGranted},
        ${METRICS_VERSION},${end.toISOString()},now())
      on conflict (day) do update set registrations=excluded.registrations,total_users=excluded.total_users,
        total_workspaces=excluded.total_workspaces,paid_workspaces=excluded.paid_workspaces,
        mrr_by_currency=excluded.mrr_by_currency,credits_consumed=excluded.credits_consumed,
        daily_grant_count=excluded.daily_grant_count,daily_grant_credits=excluded.daily_grant_credits,
        overage_absorbed=excluded.overage_absorbed,overage_by_model=excluded.overage_by_model,
        text_completed=excluded.text_completed,text_failed=excluded.text_failed,text_aborted=excluded.text_aborted,
        media_succeeded=excluded.media_succeeded,media_failed=excluded.media_failed,
        revenue_one_time=excluded.revenue_one_time,revenue_subscription=excluded.revenue_subscription,
        refunds_one_time=excluded.refunds_one_time,refunds_subscription=excluded.refunds_subscription,
        paying_users=excluded.paying_users,credits_granted=excluded.credits_granted,
        metrics_version=excluded.metrics_version,data_through=excluded.data_through,
        computed_at=excluded.computed_at returning *`
    return result
  })
}

/** 只补流量类列与版本号，不动 MRR、付费空间等快照（决策 2） */
async function writeFlows(sql: Sql, day: string, flows: Flows) {
  await sql`
    update metrics_daily set media_succeeded=${flows.mediaSucceeded},media_failed=${flows.mediaFailed},
      revenue_one_time=${JSON.stringify(flows.revenueOneTime)}::jsonb,
      revenue_subscription=${JSON.stringify(flows.revenueSubscription)}::jsonb,
      refunds_one_time=${JSON.stringify(flows.refundsOneTime)}::jsonb,
      refunds_subscription=${JSON.stringify(flows.refundsSubscription)}::jsonb,
      paying_users=${flows.payingUsers},credits_granted=${flows.creditsGranted},
      metrics_version=${METRICS_VERSION},computed_at=now()
    where day=${day}`
}

/**
 * 补算近 90 天内版本较旧或缺行的天，最早优先、每轮最多 METRICS_BACKFILL_CAP 天（决策 2）。
 * 缺行只补第一个用户注册之后的天，新站不会凭空多出空白历史。整轮先过时间防护：
 * 数据库时钟与应用时钟相差过大时本轮不补。返回本轮补算的天数。
 */
export async function backfillDailyMetrics(db: Database, day: string, appNow = new Date()) {
  const verdict = checkBulkJobTime({ appNow, dbNow: (await probeBulkJob(db)).dbNow })
  if (!verdict.ok) {
    log.warn('cron.metrics-daily.backfill_skipped', { reason: verdict.reason })
    return 0
  }
  dayBounds(day)
  const sql = db.$client
  const candidates = await sql<{ day: string; missing: boolean }[]>`
    select to_char(d, 'YYYY-MM-DD') as day, m.day is null as missing
    from generate_series(${addDays(day, 1 - METRICS_WINDOW_DAYS)}::date, ${day}::date, interval '1 day') d
    left join metrics_daily m on m.day = d::date
    where (m.day is null and d::date >= (select min(created_at at time zone 'UTC')::date from "user"))
      or m.metrics_version < ${METRICS_VERSION}
    order by d limit ${METRICS_BACKFILL_CAP}`
  for (const candidate of candidates) {
    if (candidate.missing) {
      await summarizeDailyMetrics(db, candidate.day, { snapshot: false })
      continue
    }
    const { start, end } = dayBounds(candidate.day)
    await sql.begin('isolation level repeatable read', async (tx) =>
      writeFlows(tx, candidate.day, await flowMetrics(tx, start, end)),
    )
  }
  if (candidates.length >= METRICS_BACKFILL_CAP)
    log.warn('job.cap_reached', { job: 'metrics-daily', cap: METRICS_BACKFILL_CAP })
  return candidates.length
}

/**
 * 漏斗（决策 1）：近 90 天每个注册日的用户中，截至汇总日结束有过成功生成（图片 / 视频任务、
 * 文字回复或 Agent 回合）与有过净实付的人数。各注册日人群互斥，区间可直接相加。
 */
export async function refreshCohortFunnel(db: Database, day: string) {
  const { end } = dayBounds(day)
  const windowStart = dayBounds(addDays(day, 1 - METRICS_WINDOW_DAYS)).start
  const to = end.toISOString()
  await db.$client.begin(async (sql) => {
    await sql`
      with cohort as (
        select u.id, (u.created_at at time zone 'UTC')::date as day from "user" u
        where u.created_at >= ${windowStart.toISOString()} and u.created_at < ${to}
      ), payers as (
        select distinct x.payer from (${netPayers(sql)} and p.paid_at < ${to}) x
      ), counts as (
        select c.day,
          count(*) filter (where
            exists (select 1 from ai_task t where t.user_id = c.id and t.status = 'succeeded'
              and t.updated_at < ${to})
            or exists (select 1 from ai_agent_turn a where a.user_id = c.id and a.status = 'completed'
              and a.updated_at < ${to})
            or exists (select 1 from ai_conversation v join ai_message m on m.conversation_id = v.id
              where v.user_id = c.id and m.role = 'assistant' and m.status = 'completed'
                and m.updated_at < ${to}))::int as activated,
          count(*) filter (where c.id in (select payer from payers))::int as paid
        from cohort c group by c.day
      )
      update metrics_daily m
      set cohort_activated = coalesce((select activated from counts where counts.day = m.day), 0),
        cohort_paid = coalesce((select paid from counts where counts.day = m.day), 0)
      where m.day >= ${windowStart.toISOString().slice(0, 10)}::date and m.day <= ${day}::date`
  })
}

/**
 * 按周留存（决策 1）：近 12 个 ISO 注册周（周一起，UTC）的第 1–4 周仍活跃的人数。
 * 活跃 = 该周有媒体任务、用户发出的消息、Agent 回合或积分消耗任一记录；未过完的周不写行。
 */
export async function refreshCohortRetention(db: Database, day: string) {
  const { end } = dayBounds(day)
  const to = end.toISOString()
  await db.$client.begin(async (sql) => {
    // 日期与时间比较按 UTC，避免会话时区把周边界挪动
    await sql`set local time zone 'UTC'`
    await sql`
      with weeks as (
        select generate_series(date_trunc('week', ${day}::date) - ${METRICS_COHORT_WEEKS - 1} * interval '7 day',
          date_trunc('week', ${day}::date), interval '7 day')::date as week
      ), cells as (
        select w.week, k.offset_ as week_offset, (w.week + 7 * k.offset_)::timestamptz as active_from,
          (w.week + 7 * (k.offset_ + 1))::timestamptz as active_to
        from weeks w cross join generate_series(1, 4) as k(offset_)
        where (w.week + 7 * (k.offset_ + 1))::timestamptz <= ${to}::timestamptz
      ), cohort as (
        select u.id, date_trunc('week', u.created_at)::date as week from "user" u
        where u.created_at >= (select min(week) from weeks)::timestamptz
          and u.created_at < ((select max(week) from weeks) + 7)::timestamptz
      )
      insert into metrics_cohort_weekly (cohort_week, week_offset, cohort_size, retained, data_through, computed_at)
      select cells.week, cells.week_offset,
        (select count(*) from cohort c where c.week = cells.week)::int,
        (select count(*) from cohort c where c.week = cells.week and (
          exists (select 1 from ai_task t where t.user_id = c.id
            and t.created_at >= cells.active_from and t.created_at < cells.active_to)
          or exists (select 1 from ai_agent_turn a where a.user_id = c.id
            and a.created_at >= cells.active_from and a.created_at < cells.active_to)
          or exists (select 1 from ai_conversation v join ai_message m on m.conversation_id = v.id
            where v.user_id = c.id and m.role = 'user'
              and m.created_at >= cells.active_from and m.created_at < cells.active_to)
          or exists (select 1 from credit_ledger l where l.user_id = c.id and l.type = 'consume'
            and l.created_at >= cells.active_from and l.created_at < cells.active_to)))::int,
        ${to}, now()
      from cells
      on conflict (cohort_week, week_offset) do update set cohort_size = excluded.cohort_size,
        retained = excluded.retained, data_through = excluded.data_through,
        computed_at = excluded.computed_at`
  })
}

/** 一轮每日汇总：前一日 → 补历史 → 刷新漏斗 → 重算留存；均为覆盖写，重跑结果相同 */
export async function runMetricsDailyRound(db: Database, day: string, appNow = new Date()) {
  await summarizeDailyMetrics(db, day)
  const backfilled = await backfillDailyMetrics(db, day, appNow)
  await refreshCohortFunnel(db, day)
  await refreshCohortRetention(db, day)
  return { backfilled }
}

export async function runMetricsDaily(context: { db: DatabaseAccess }, scheduledTime: number) {
  const day = new Date(scheduledTime - DAY_MS).toISOString().slice(0, 10)
  const { backfilled } = await runMetricsDailyRound(context.db.business(), day)
  log.info('cron.metrics-daily', { day, backfilled })
}

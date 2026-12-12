import { configuredSiteIds, UNASSIGNED_SITE } from '@saas/config'
import {
  countPayingUsersByBucket,
  countPayingUsersByBucketGrouped,
  type Database,
  funnelCheckText,
  METRICS_VERSION,
  netPayers,
  paymentExcluded,
  populationCtes,
  populationDigests,
  populationDigestsBySite,
  probeBulkJob,
  type SiteMetricScope,
  type MetricsSql as Sql,
  siteBucket,
  siteCondition,
} from '@saas/db'
import type { DatabaseAccess } from '@saas/platform'
import { checkBulkJobTime } from '@saas/shared/bulk-job'
import { log } from '@saas/shared/log'
import templateConfig from '../../../../template.config.ts'
import { WORKSPACE_CLEANUP_CRON } from './workspace-cleanup.ts'

/**
 * 与每日空间清理共用 UTC 03:00 触发器汇总前一日（Cloudflare 免费版每账号最多 5 个 Cron 触发器，
 * 不再单独占用一个）；两项任务互不影响，见 src/index.ts。
 */
export const METRICS_DAILY_CRON = WORKSPACE_CLEANUP_CRON

/**
 * 每轮整段重算可重算列的最近 UTC 日数（含汇总日）：迟到的付款、退款与对账在这段内自然纠正，
 * 超过这段才到的事件不再回写（已知限制，见 design 决策 1）
 */
export const METRICS_RECOMPUTE_DAYS = 35
/** 历史补算覆盖的天数（含汇总日） */
export const METRICS_WINDOW_DAYS = 90
/**
 * 每轮最多补算的历史天数：35 天以前的全部剩余天。一轮就补完，名单连续几晚都在变也不会有中间的天
 * 一直轮不到（exclude-test-accounts-from-metrics 决策 4）
 */
export const METRICS_BACKFILL_CAP = METRICS_WINDOW_DAYS - METRICS_RECOMPUTE_DAYS
/** 漏斗刷新的注册日天数：90 天及其上一段等长时间，概况比较上期付费转化时两段截止时间相同 */
export const METRICS_FUNNEL_DAYS = 2 * METRICS_WINDOW_DAYS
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

/**
 * 可重算的日指标：除每月订阅收入与付费空间（运行时观察到的快照，无法回溯）外的全部列。
 * 重算与补历史只写这些列；依赖会被清理的内容的几列只在行过期时重写，见 contentColumns
 * （exclude-test-accounts-from-metrics 决策 4）。
 */
export interface Flows {
  registrations: number
  totalUsers: number
  totalWorkspaces: number
  /** 积分类合计按 bigint 精确求和、全程用 BigInt，不经双精度（列为 bigint，一天合计可超过 2^53） */
  creditsConsumed: bigint
  dailyGrantCount: number
  dailyGrantCredits: bigint
  overageAbsorbed: bigint
  overageByModel: Record<string, bigint>
  textCompleted: number
  textFailed: number
  textAborted: number
  revenueOneTime: Money
  revenueSubscription: Money
  refundsOneTime: Money
  refundsSubscription: Money
  payingUsers: number
  creditsGranted: bigint
  mediaSucceeded: number
  mediaFailed: number
}
const emptyFlows = (): Flows => ({
  registrations: 0,
  totalUsers: 0,
  totalWorkspaces: 0,
  creditsConsumed: 0n,
  dailyGrantCount: 0,
  dailyGrantCredits: 0n,
  overageAbsorbed: 0n,
  overageByModel: {},
  textCompleted: 0,
  textFailed: 0,
  textAborted: 0,
  revenueOneTime: {},
  revenueSubscription: {},
  refundsOneTime: {},
  refundsSubscription: {},
  payingUsers: 0,
  creditsGranted: 0n,
  mediaSucceeded: 0,
  mediaFailed: 0,
})

/**
 * 积分流水归属（决策 2）：有操作用户（消耗、结算退回）的按该用户，只有空间的（发放、每日赠送）按空间的
 * 代表所有者。管理员给自己个人空间的发放因管理员不计入而不计，取代第 3 版的审计判定。
 */
const ledgerCounted = (sql: Sql) => sql`(case when l.user_id is not null
  then l.user_id not in (select id from x_users) else l.workspace_id not in (select id from x_workspaces) end)`

export interface SiteMetricsTarget {
  readonly siteKey: string
  readonly filter: SiteMetricScope
  /** 仅更新已有行、不新增缺行（用于所有未归属源数据均已补标归站后清理旧的 __unassigned__ 汇总行） */
  readonly existingOnly?: boolean
}

/**
 * 区间 [from, to) 内各 UTC 日的可重算指标，每类指标一条查询读完整段、按日聚合。测试账号与管理员的数据
 * 按决策 2 的归属规则剔除（populationCtes）：注册与存量按用户本人，空间数按代表所有者，积分流水见
 * ledgerCounted，超额按预扣的用户，文字回复按对话的用户，媒体按任务的用户，收入、退款与付款人数按付款人。
 * 分站汇总（传 `siteFilter`）时：账号按 `u.site`，空间/付款/退款/积分/超额/对话/媒体任务按关联的 `organization.site`。
 * 毛收入按付款时间、退款按退款时间并按原付款类型归类。调用方须在可重复读事务里调用，各条查询与各天
 * 共用同一快照。上下界都是 UTC 零点。
 */
async function flowsByDay(
  sql: Sql,
  fromDay: string,
  toDayExclusive: string,
  siteFilter?: SiteMetricScope,
) {
  const from = dayBounds(fromDay).start.toISOString()
  const to = dayBounds(toDayExclusive).start.toISOString()
  // 资格剔除全局统一，不按站点截断（防止异站管理员/测试账号跨站活动漏剔除）
  const ctes = populationCtes(sql)
  const userSite = siteFilter ? sql`and ${siteCondition(sql, 'u.site', siteFilter)}` : sql``
  const orgSite = siteFilter ? sql`and ${siteCondition(sql, 'o.site', siteFilter)}` : sql``
  const [usersBefore] = await sql<{ total: number; workspaces: number }[]>`
    with ${ctes}
    select (select count(*) from "user" u where u.created_at < ${from}
        and u.id not in (select id from x_users) ${userSite})::int as total,
      (select count(*) from organization o where o.created_at < ${from}
        and (o.deleted_at is null or o.deleted_at >= ${from})
        and o.id not in (select id from x_workspaces) ${orgSite})::int as workspaces`
  const signups = await sql<{ day: string; count: number }[]>`
    with ${ctes}
    select to_char(u.created_at at time zone 'UTC', 'YYYY-MM-DD') as day, count(*)::int as count
    from "user" u where u.created_at >= ${from} and u.created_at < ${to}
      and u.id not in (select id from x_users) ${userSite}
    group by 1`
  // 日末空间数 = 之前的存量 + 每日新建 − 每日删除
  const spaceMoves = await sql<{ day: string; delta: number }[]>`
    with ${ctes}, counted as (select * from organization o where o.id not in (select id from x_workspaces) ${orgSite})
    select day, sum(delta)::int as delta from (
      select to_char(created_at at time zone 'UTC', 'YYYY-MM-DD') as day, 1 as delta from counted
      where created_at >= ${from} and created_at < ${to}
      union all
      select to_char(deleted_at at time zone 'UTC', 'YYYY-MM-DD'), -1 from counted
      where deleted_at >= ${from} and deleted_at < ${to}
    ) x group by 1`
  const ledger = await sql<
    { day: string; consumed: string; dailyCount: number; dailyCredits: string; granted: string }[]
  >`
    with ${ctes}
    select to_char(l.created_at at time zone 'UTC', 'YYYY-MM-DD') as day,
      coalesce(-sum(l.delta) filter (where l.type = 'consume'), 0)::bigint::text as consumed,
      count(*) filter (where l.type = 'grant' and l.ref_type = 'daily')::int as "dailyCount",
      coalesce(sum(l.delta) filter (where l.type = 'grant' and l.ref_type = 'daily'), 0)::bigint::text as "dailyCredits",
      coalesce(sum(l.delta) filter (where l.type in ('grant', 'adjust') and l.delta > 0), 0)::bigint::text as granted
    from credit_ledger l ${siteFilter ? sql`join organization o on o.id = l.workspace_id` : sql``}
    where l.created_at >= ${from} and l.created_at < ${to}
      and (l.type = 'consume' or (l.type in ('grant', 'adjust') and l.delta > 0))
      and ${ledgerCounted(sql)} ${orgSite}
    group by 1`
  // hold 的 updated_at 是结算时间；无消息的媒体 hold 归入 unknown，P4 可扩展关联。
  const overage = await sql<{ day: string; model: string; amount: string }[]>`
    with ${ctes}
    select to_char(h.updated_at at time zone 'UTC', 'YYYY-MM-DD') as day,
      coalesce(m.model_key, 'unknown') as model, sum(h.overage_absorbed)::bigint::text as amount
    from credit_hold h ${siteFilter ? sql`join organization o on o.id = h.workspace_id` : sql``}
      left join ai_message m on h.ref_type = 'ai_message' and m.id = h.ref_id
    where h.status = 'captured' and h.updated_at >= ${from} and h.updated_at < ${to}
      and h.overage_absorbed > 0 and h.user_id not in (select id from x_users) ${orgSite}
    group by 1, 2`
  const text = await sql<{ day: string; completed: number; failed: number; aborted: number }[]>`
    with ${ctes}
    select to_char(m.updated_at at time zone 'UTC', 'YYYY-MM-DD') as day,
      count(*) filter (where m.status = 'completed')::int as completed,
      count(*) filter (where m.status = 'failed')::int as failed,
      count(*) filter (where m.status = 'aborted')::int as aborted
    from ai_message m join ai_conversation c on c.id = m.conversation_id
      ${siteFilter ? sql`join organization o on o.id = c.workspace_id` : sql``}
    where m.role = 'assistant' and m.status in ('completed', 'failed', 'aborted')
      and m.updated_at >= ${from} and m.updated_at < ${to}
      and c.user_id not in (select id from x_users) ${orgSite}
    group by 1`
  type Amount = { day: string; currency: string; oneTime: boolean; amount: number }
  const revenue = await sql<Amount[]>`
    with ${ctes}
    select to_char(p.paid_at at time zone 'UTC', 'YYYY-MM-DD') as day, upper(p.currency) as currency,
      p.kind = 'one_time' as "oneTime", sum(p.amount)::float8 as amount
    from payment p ${siteFilter ? sql`join organization o on o.id = p.workspace_id` : sql``}
      left join purchase pu on pu.id = p.purchase_id
    where p.paid_at >= ${from} and p.paid_at < ${to} and not ${paymentExcluded(sql)} ${orgSite}
    group by 1, 2, 3`
  // 退款按明细时间扣。对账只更新了累计已退金额、明细还没入库的差额没有退款时间，记在付款
  // updated_at 那天；明细到达时付款随之更新、差额归零，近 METRICS_RECOMPUTE_DAYS 天整段重算时纠正。
  // 差额的明细合计按这批付款一次聚合，不逐笔扫明细表。退款随原付款的付款人及原付款站点归属。
  const refunds = await sql<Amount[]>`
    with ${ctes}, pending as (
      select p.id, p.updated_at, upper(p.currency) as currency, p.kind = 'one_time' as "oneTime",
        p.refunded_amount
      from payment p ${siteFilter ? sql`join organization o on o.id = p.workspace_id` : sql``}
        left join purchase pu on pu.id = p.purchase_id
      where p.refunded_amount > 0 and p.updated_at >= ${from} and p.updated_at < ${to}
        and not ${paymentExcluded(sql)} ${orgSite}
    ), detailed as (
      select r.payment_id, sum(r.amount) as amount from payment_refund r
      where r.payment_id in (select id from pending) group by r.payment_id
    )
    select day, currency, "oneTime", sum(amount)::float8 as amount from (
      select to_char(r.created_at at time zone 'UTC', 'YYYY-MM-DD') as day, upper(r.currency) as currency,
        p.kind = 'one_time' as "oneTime", r.amount
      from payment_refund r join payment p on p.id = r.payment_id
        ${siteFilter ? sql`join organization o on o.id = p.workspace_id` : sql``}
        left join purchase pu on pu.id = p.purchase_id
      where r.created_at >= ${from} and r.created_at < ${to} and not ${paymentExcluded(sql)} ${orgSite}
      union all
      select to_char(g.updated_at at time zone 'UTC', 'YYYY-MM-DD'), g.currency, g."oneTime", g.refunded_amount - coalesce(d.amount, 0)
      from pending g left join detailed d on d.payment_id = g.id
    ) x where amount > 0 group by 1, 2, 3`
  // 媒体任务按完成时间归日：终态后补结算会更新 updated_at，不能用它；缺完成时间的旧记录
  // 退回 updated_at。updated_at 不早于完成时间，下界条件可用 (status, updated_at) 索引。取消的任务不计成败。
  const media = await sql<{ day: string; succeeded: number; failed: number }[]>`
    with ${ctes}
    select to_char(coalesce(t.finished_at, t.updated_at) at time zone 'UTC', 'YYYY-MM-DD') as day,
      count(*) filter (where t.status = 'succeeded')::int as succeeded,
      count(*) filter (where t.status = 'failed')::int as failed
    from ai_task t ${siteFilter ? sql`join organization o on o.id = t.workspace_id` : sql``}
    where t.status in ('succeeded', 'failed') and t.updated_at >= ${from}
      and coalesce(t.finished_at, t.updated_at) >= ${from} and coalesce(t.finished_at, t.updated_at) < ${to}
      and t.user_id not in (select id from x_users) ${orgSite}
    group by 1`
  const payers = await countPayingUsersByBucket(
    sql,
    dayBounds(fromDay).start,
    dayBounds(toDayExclusive).start,
    'day',
    siteFilter,
  )

  const result = new Map<string, Flows>()
  for (let day = fromDay; day < toDayExclusive; day = addDays(day, 1)) result.set(day, emptyFlows())
  const at = (day: string) => result.get(day) ?? emptyFlows()
  for (const row of signups) at(row.day).registrations = row.count
  const moves = new Map(spaceMoves.map((row) => [row.day, row.delta]))
  let users = usersBefore?.total ?? 0
  let spaces = usersBefore?.workspaces ?? 0
  for (const [day, value] of result) {
    users += value.registrations
    spaces += moves.get(day) ?? 0
    value.totalUsers = users
    value.totalWorkspaces = spaces
  }
  for (const row of ledger) {
    const value = at(row.day)
    value.creditsConsumed = BigInt(row.consumed)
    value.dailyGrantCount = row.dailyCount
    value.dailyGrantCredits = BigInt(row.dailyCredits)
    value.creditsGranted = BigInt(row.granted)
  }
  for (const row of overage) {
    const value = at(row.day)
    value.overageByModel[row.model] = BigInt(row.amount)
    value.overageAbsorbed += BigInt(row.amount)
  }
  for (const row of text) {
    const value = at(row.day)
    value.textCompleted = row.completed
    value.textFailed = row.failed
    value.textAborted = row.aborted
  }
  for (const row of revenue) {
    const target = row.oneTime ? at(row.day).revenueOneTime : at(row.day).revenueSubscription
    target[row.currency] = row.amount
  }
  for (const row of refunds) {
    const target = row.oneTime ? at(row.day).refundsOneTime : at(row.day).refundsSubscription
    target[row.currency] = row.amount
  }
  for (const row of media) {
    at(row.day).mediaSucceeded = row.succeeded
    at(row.day).mediaFailed = row.failed
  }
  for (const [day, count] of payers) if (result.has(day)) at(day).payingUsers = count
  return result
}

/**
 * 多站单次分组扫描：在一个可重复读快照里对每张明细表只扫一次，按 `siteBucket`（已配置站点或 `__unassigned__`）
 * 与 UTC 日分组产出全部站点的可重算流量，避免按站循环重复扫描源表。资格剔除仍使用全局 `populationCtes`。
 */
async function flowsByDayGroupedBySite(
  sql: Sql,
  fromDay: string,
  toDayExclusive: string,
  knownSites: readonly string[],
  activeSites: readonly string[],
): Promise<Map<string, Map<string, Flows>>> {
  const from = dayBounds(fromDay).start.toISOString()
  const to = dayBounds(toDayExclusive).start.toISOString()
  const ctes = populationCtes(sql)
  const uBucket = siteBucket(sql, 'u.site', knownSites)
  const oBucket = siteBucket(sql, 'o.site', knownSites)

  const usersBeforeRows = await sql<{ site: string; total: number }[]>`
    with ${ctes}
    select ${uBucket} as site, count(*)::int as total
    from "user" u
    where u.created_at < ${from} and u.id not in (select id from x_users)
    group by 1`
  const spacesBeforeRows = await sql<{ site: string; workspaces: number }[]>`
    with ${ctes}
    select ${oBucket} as site, count(*)::int as workspaces
    from organization o
    where o.created_at < ${from}
      and (o.deleted_at is null or o.deleted_at >= ${from})
      and o.id not in (select id from x_workspaces)
    group by 1`
  const signups = await sql<{ site: string; day: string; count: number }[]>`
    with ${ctes}
    select ${uBucket} as site, to_char(u.created_at at time zone 'UTC', 'YYYY-MM-DD') as day,
      count(*)::int as count
    from "user" u
    where u.created_at >= ${from} and u.created_at < ${to}
      and u.id not in (select id from x_users)
    group by 1, 2`
  const spaceMoves = await sql<{ site: string; day: string; delta: number }[]>`
    with ${ctes}, counted as (
      select ${oBucket} as site, o.created_at, o.deleted_at
      from organization o where o.id not in (select id from x_workspaces)
    )
    select site, day, sum(delta)::int as delta from (
      select site, to_char(created_at at time zone 'UTC', 'YYYY-MM-DD') as day, 1 as delta from counted
      where created_at >= ${from} and created_at < ${to}
      union all
      select site, to_char(deleted_at at time zone 'UTC', 'YYYY-MM-DD'), -1 from counted
      where deleted_at >= ${from} and deleted_at < ${to}
    ) x group by 1, 2`
  const ledger = await sql<
    {
      site: string
      day: string
      consumed: string
      dailyCount: number
      dailyCredits: string
      granted: string
    }[]
  >`
    with ${ctes}
    select ${oBucket} as site, to_char(l.created_at at time zone 'UTC', 'YYYY-MM-DD') as day,
      coalesce(-sum(l.delta) filter (where l.type = 'consume'), 0)::bigint::text as consumed,
      count(*) filter (where l.type = 'grant' and l.ref_type = 'daily')::int as "dailyCount",
      coalesce(sum(l.delta) filter (where l.type = 'grant' and l.ref_type = 'daily'), 0)::bigint::text as "dailyCredits",
      coalesce(sum(l.delta) filter (where l.type in ('grant', 'adjust') and l.delta > 0), 0)::bigint::text as granted
    from credit_ledger l join organization o on o.id = l.workspace_id
    where l.created_at >= ${from} and l.created_at < ${to}
      and (l.type = 'consume' or (l.type in ('grant', 'adjust') and l.delta > 0))
      and ${ledgerCounted(sql)}
    group by 1, 2`
  const overage = await sql<{ site: string; day: string; model: string; amount: string }[]>`
    with ${ctes}
    select ${oBucket} as site, to_char(h.updated_at at time zone 'UTC', 'YYYY-MM-DD') as day,
      coalesce(m.model_key, 'unknown') as model, sum(h.overage_absorbed)::bigint::text as amount
    from credit_hold h join organization o on o.id = h.workspace_id
      left join ai_message m on h.ref_type = 'ai_message' and m.id = h.ref_id
    where h.status = 'captured' and h.updated_at >= ${from} and h.updated_at < ${to}
      and h.overage_absorbed > 0 and h.user_id not in (select id from x_users)
    group by 1, 2, 3`
  const text = await sql<
    { site: string; day: string; completed: number; failed: number; aborted: number }[]
  >`
    with ${ctes}
    select ${oBucket} as site, to_char(m.updated_at at time zone 'UTC', 'YYYY-MM-DD') as day,
      count(*) filter (where m.status = 'completed')::int as completed,
      count(*) filter (where m.status = 'failed')::int as failed,
      count(*) filter (where m.status = 'aborted')::int as aborted
    from ai_message m join ai_conversation c on c.id = m.conversation_id
      join organization o on o.id = c.workspace_id
    where m.role = 'assistant' and m.status in ('completed', 'failed', 'aborted')
      and m.updated_at >= ${from} and m.updated_at < ${to}
      and c.user_id not in (select id from x_users)
    group by 1, 2`
  type SiteAmount = {
    site: string
    day: string
    currency: string
    oneTime: boolean
    amount: number
  }
  const revenue = await sql<SiteAmount[]>`
    with ${ctes}
    select ${oBucket} as site, to_char(p.paid_at at time zone 'UTC', 'YYYY-MM-DD') as day,
      upper(p.currency) as currency, p.kind = 'one_time' as "oneTime", sum(p.amount)::float8 as amount
    from payment p join organization o on o.id = p.workspace_id
      left join purchase pu on pu.id = p.purchase_id
    where p.paid_at >= ${from} and p.paid_at < ${to} and not ${paymentExcluded(sql)}
    group by 1, 2, 3, 4`
  const refunds = await sql<SiteAmount[]>`
    with ${ctes}, pending as (
      select ${oBucket} as site, p.id, p.updated_at, upper(p.currency) as currency,
        p.kind = 'one_time' as "oneTime", p.refunded_amount
      from payment p join organization o on o.id = p.workspace_id
        left join purchase pu on pu.id = p.purchase_id
      where p.refunded_amount > 0 and p.updated_at >= ${from} and p.updated_at < ${to}
        and not ${paymentExcluded(sql)}
    ), detailed as (
      select r.payment_id, sum(r.amount) as amount from payment_refund r
      where r.payment_id in (select id from pending) group by r.payment_id
    )
    select site, day, currency, "oneTime", sum(amount)::float8 as amount from (
      select ${oBucket} as site, to_char(r.created_at at time zone 'UTC', 'YYYY-MM-DD') as day,
        upper(r.currency) as currency, p.kind = 'one_time' as "oneTime", r.amount
      from payment_refund r join payment p on p.id = r.payment_id
        join organization o on o.id = p.workspace_id
        left join purchase pu on pu.id = p.purchase_id
      where r.created_at >= ${from} and r.created_at < ${to} and not ${paymentExcluded(sql)}
      union all
      select g.site, to_char(g.updated_at at time zone 'UTC', 'YYYY-MM-DD'), g.currency, g."oneTime",
        g.refunded_amount - coalesce(d.amount, 0)
      from pending g left join detailed d on d.payment_id = g.id
    ) x where amount > 0 group by 1, 2, 3, 4`
  const media = await sql<{ site: string; day: string; succeeded: number; failed: number }[]>`
    with ${ctes}
    select ${oBucket} as site,
      to_char(coalesce(t.finished_at, t.updated_at) at time zone 'UTC', 'YYYY-MM-DD') as day,
      count(*) filter (where t.status = 'succeeded')::int as succeeded,
      count(*) filter (where t.status = 'failed')::int as failed
    from ai_task t join organization o on o.id = t.workspace_id
    where t.status in ('succeeded', 'failed') and t.updated_at >= ${from}
      and coalesce(t.finished_at, t.updated_at) >= ${from}
      and coalesce(t.finished_at, t.updated_at) < ${to}
      and t.user_id not in (select id from x_users)
    group by 1, 2`
  const payersBySite = await countPayingUsersByBucketGrouped(
    sql,
    dayBounds(fromDay).start,
    dayBounds(toDayExclusive).start,
    'day',
    knownSites,
  )

  const usersBefore = new Map(usersBeforeRows.map((row) => [row.site, row.total]))
  const spacesBefore = new Map(spacesBeforeRows.map((row) => [row.site, row.workspaces]))
  const movesBySite = new Map<string, Map<string, number>>()
  for (const row of spaceMoves) {
    let m = movesBySite.get(row.site)
    if (!m) {
      m = new Map()
      movesBySite.set(row.site, m)
    }
    m.set(row.day, row.delta)
  }

  const bySite = new Map<string, Map<string, Flows>>()
  for (const siteKey of activeSites) {
    const days = new Map<string, Flows>()
    for (let day = fromDay; day < toDayExclusive; day = addDays(day, 1)) days.set(day, emptyFlows())
    bySite.set(siteKey, days)
  }
  const at = (siteKey: string, day: string) => bySite.get(siteKey)?.get(day)

  for (const row of signups) {
    const target = at(row.site, row.day)
    if (target) target.registrations = row.count
  }
  for (const [siteKey, days] of bySite) {
    const moves = movesBySite.get(siteKey)
    let users = usersBefore.get(siteKey) ?? 0
    let spaces = spacesBefore.get(siteKey) ?? 0
    for (const [day, value] of days) {
      users += value.registrations
      spaces += moves?.get(day) ?? 0
      value.totalUsers = users
      value.totalWorkspaces = spaces
    }
  }
  for (const row of ledger) {
    const value = at(row.site, row.day)
    if (!value) continue
    value.creditsConsumed = BigInt(row.consumed)
    value.dailyGrantCount = row.dailyCount
    value.dailyGrantCredits = BigInt(row.dailyCredits)
    value.creditsGranted = BigInt(row.granted)
  }
  for (const row of overage) {
    const value = at(row.site, row.day)
    if (!value) continue
    value.overageByModel[row.model] = BigInt(row.amount)
    value.overageAbsorbed += BigInt(row.amount)
  }
  for (const row of text) {
    const value = at(row.site, row.day)
    if (!value) continue
    value.textCompleted = row.completed
    value.textFailed = row.failed
    value.textAborted = row.aborted
  }
  for (const row of revenue) {
    const value = at(row.site, row.day)
    if (!value) continue
    const target = row.oneTime ? value.revenueOneTime : value.revenueSubscription
    target[row.currency] = row.amount
  }
  for (const row of refunds) {
    const value = at(row.site, row.day)
    if (!value) continue
    const target = row.oneTime ? value.refundsOneTime : value.refundsSubscription
    target[row.currency] = row.amount
  }
  for (const row of media) {
    const value = at(row.site, row.day)
    if (!value) continue
    value.mediaSucceeded = row.succeeded
    value.mediaFailed = row.failed
  }
  for (const [siteKey, days] of payersBySite) {
    for (const [day, count] of days) {
      const value = at(siteKey, day)
      if (value) value.payingUsers = count
    }
  }
  return bySite
}

/** 单次分组扫描汇总指定日的各站 MRR 与付费空间快照（全局剔除名单） */
async function mrrSnapshotGroupedBySite(
  sql: Sql,
  day: string,
  knownSites: readonly string[],
): Promise<Map<string, { mrr: Money; paidCount: number }>> {
  const { end } = dayBounds(day)
  const oBucket = siteBucket(sql, 'o.site', knownSites)
  const rows = await sql<{ site: string; currency: string; workspace_id: string; mrr: number }[]>`
    with ${populationCtes(sql)}
    select ${oBucket} as site, upper(p.currency) as currency, s.workspace_id,
      sum(p.amount::numeric / case when p.interval='year' then 12 else 1 end)::float8 as mrr
    from subscription s join plan_price p on p.id=s.plan_price_id
    join organization o on o.id=s.workspace_id
    where s.created_at < ${end.toISOString()} and p.amount>0 and p.interval in ('month','year')
      and s.status in ('active','canceled','expired')
      and s.current_period_start < ${end.toISOString()} and s.current_period_end >= ${end.toISOString()}
      and (o.deleted_at is null or o.deleted_at >= ${end.toISOString()})
      and s.workspace_id not in (select id from x_workspaces)
    group by 1, 2, 3`
  const acc = new Map<string, { mrr: Money; workspaces: Set<string> }>()
  for (const row of rows) {
    let entry = acc.get(row.site)
    if (!entry) {
      entry = { mrr: {}, workspaces: new Set() }
      acc.set(row.site, entry)
    }
    entry.mrr[row.currency] = (entry.mrr[row.currency] ?? 0) + row.mrr
    entry.workspaces.add(row.workspace_id)
  }
  return new Map(
    [...acc].map(([site, { mrr, workspaces }]) => [site, { mrr, paidCount: workspaces.size }]),
  )
}

/**
 * 写 metrics_daily 的事务第一条都先锁表（SHARE ROW EXCLUSIVE：与自身互斥，不挡概况页读取）。
 * 同一汇总日的两轮重叠时（重试、手动补跑），整段重算与漏斗刷新会按不同顺序锁行而死锁
 * （40P01）；锁表让重叠的轮次串行。LOCK 不取快照，可重复读事务的快照在拿到锁之后的第一条
 * 查询才定，等锁的一方读到的是另一方已提交的结果，不会再因并发写报 40001。只有这个任务
 * 写这张表。出处：可重复读与可串行化事务须在任何查询前加锁
 * https://www.postgresql.org/docs/17/explicit-locking.html （2026-12-09 核对）
 */
const lockMetricsDaily = (sql: Sql) => sql`lock table metrics_daily in share row exclusive mode`
const lockMetricsDailySite = (sql: Sql) =>
  sql`lock table metrics_daily_site in share row exclusive mode`
const lockMetricsCohortWeekly = (sql: Sql) =>
  sql`lock table metrics_cohort_weekly in share row exclusive mode`
const lockMetricsCohortWeeklySite = (sql: Sql) =>
  sql`lock table metrics_cohort_weekly_site in share row exclusive mode`
const lockMetricsTable = (sql: Sql, target?: SiteMetricsTarget) =>
  target ? lockMetricsDailySite(sql) : lockMetricsDaily(sql)
const lockCohortTable = (sql: Sql, target?: SiteMetricsTarget) =>
  target ? lockMetricsCohortWeeklySite(sql) : lockMetricsCohortWeekly(sql)

/**
 * 汇总一天并覆盖写；重复运行不会累计。订阅为运行时观察到的日末有效状态。整天在一个可重复读
 * 事务里锁表后读同一快照。
 * `snapshot: false` 用于补算没有行的历史天：MRR 与付费空间无法回溯，记为空与 0；
 * INSERT … ON CONFLICT 在正常汇总已先写入该日时只补可重算列、版本号与名单摘要，保留原快照和汇总时间。
 */
export async function summarizeDailyMetrics(
  db: Database,
  day: string,
  options: { snapshot?: boolean } = {},
) {
  const snapshot = options.snapshot ?? true
  return db.$client.begin('isolation level repeatable read', async (sql) => {
    await lockMetricsDaily(sql)
    return summarizeIn(sql, day, snapshot)
  })
}

const recomputableColumns = [
  'registrations',
  'total_users',
  'total_workspaces',
  'credits_consumed',
  'daily_grant_count',
  'daily_grant_credits',
  'overage_absorbed',
  'overage_by_model',
  'text_completed',
  'text_failed',
  'text_aborted',
  'media_succeeded',
  'media_failed',
  'revenue_one_time',
  'revenue_subscription',
  'refunds_one_time',
  'refunds_subscription',
  'paying_users',
  'credits_granted',
] as const

/**
 * 依赖会被清理的内容（对话、消息、媒体任务）的列：删空间、删号后内容按保留期删除，再算只会变少。
 * 行没过期（版本是当前版、名单没变）时保留原值，只在过期时重写；过期重写时已清理的内容补不回来，
 * 是写进口径说明的已知限制。超额总数虽来自不删的预扣，也随「按模型」一起保留，两者才对得上。
 */
const contentColumns: readonly string[] = [
  'overage_absorbed',
  'overage_by_model',
  'text_completed',
  'text_failed',
  'text_aborted',
  'media_succeeded',
  'media_failed',
]

/** 把 `next`（v 或 excluded）里的可重算列、版本与摘要写到已有行 `row` 的 SET 子句文本 */
const recomputedSet = (row: string, next: string) =>
  [
    ...recomputableColumns.map((column) =>
      contentColumns.includes(column)
        ? `${column} = case when ${row}.metrics_version < ${METRICS_VERSION}
            or ${row}.population_digest is distinct from ${next}.population_digest
            then ${next}.${column} else ${row}.${column} end`
        : `${column} = ${next}.${column}`,
    ),
    `metrics_version = ${METRICS_VERSION}`,
    `population_digest = ${next}.population_digest`,
  ].join(', ')

/** exactJson 里 BigInt 的临时标记，只含 JSON 不转义的字符 */
const BIGINT_MARK = '__metrics_bigint__:'
/**
 * JSON 文本，BigInt 原样写成 JSON 数字（不经双精度）：先换成带标记的字符串，再去掉引号与标记。
 * PostgreSQL 按 numeric 解析 JSON 数字，写入 bigint 列与 jsonb 都是精确的
 */
export const exactJson = (value: unknown) =>
  JSON.stringify(value, (_, item) =>
    typeof item === 'bigint' ? `${BIGINT_MARK}${item}` : item,
  ).replace(new RegExp(`"${BIGINT_MARK}(-?[0-9]+)"`, 'g'), '$1')

/** 可重算列的写入值；jsonb 写成 JSON 文本，由调用方 ::text::jsonb 转换 */
function flowColumns(value: Flows) {
  return {
    registrations: value.registrations,
    total_users: value.totalUsers,
    total_workspaces: value.totalWorkspaces,
    credits_consumed: value.creditsConsumed,
    daily_grant_count: value.dailyGrantCount,
    daily_grant_credits: value.dailyGrantCredits,
    overage_absorbed: value.overageAbsorbed,
    overage_by_model: value.overageByModel,
    text_completed: value.textCompleted,
    text_failed: value.textFailed,
    text_aborted: value.textAborted,
    media_succeeded: value.mediaSucceeded,
    media_failed: value.mediaFailed,
    revenue_one_time: value.revenueOneTime,
    revenue_subscription: value.revenueSubscription,
    refunds_one_time: value.refundsOneTime,
    refunds_subscription: value.refundsSubscription,
    paying_users: value.payingUsers,
    credits_granted: value.creditsGranted,
  }
}

/**
 * 旧版本任务新写的行没有快照两列，它当时的空间数与付费空间数就是 total_workspaces、paid_workspaces：
 * 重算改掉总空间数之前先留下来，付费转化才一直是同一次快照的两个数相除。旧任务覆写已有行时只改了
 * paid_workspaces，快照两列保持新任务写的那对值，读取方见二者不等就不算比率
 */
const keepSnapshotWorkspaces = (sql: Sql, row: string) =>
  sql.unsafe(`snapshot_workspaces = coalesce(${row}.snapshot_workspaces, ${row}.total_workspaces),
    snapshot_paid_workspaces = coalesce(${row}.snapshot_paid_workspaces, ${row}.paid_workspaces),`)

async function summarizeIn(
  sql: Sql,
  day: string,
  snapshot: boolean,
  known?: { flows: Flows; digest: string; mrr?: Money; paidCount?: number },
  target?: SiteMetricsTarget,
) {
  const { end } = dayBounds(day)
  const siteFilter = target?.filter
  // 跨空间汇总仅在 jobs 执行；所有日期均为 UTC。快照使用全局代表所有者剔除名单。
  let mrr: Record<string, number>
  let paidCount: number
  if (snapshot && known?.mrr !== undefined && known?.paidCount !== undefined) {
    mrr = known.mrr
    paidCount = known.paidCount
  } else {
    const paid = snapshot
      ? await sql<{ currency: string; mrr: number; workspace_id: string }[]>`
      with ${populationCtes(sql)}
      select upper(p.currency) as currency, s.workspace_id,
        sum(p.amount::numeric / case when p.interval='year' then 12 else 1 end)::float8 as mrr
      from subscription s join plan_price p on p.id=s.plan_price_id
      join organization o on o.id=s.workspace_id
      where s.created_at < ${end.toISOString()} and p.amount>0 and p.interval in ('month','year')
        and s.status in ('active','canceled','expired')
        and s.current_period_start < ${end.toISOString()} and s.current_period_end >= ${end.toISOString()}
        and (o.deleted_at is null or o.deleted_at >= ${end.toISOString()})
        and s.workspace_id not in (select id from x_workspaces)
        ${siteFilter ? sql`and ${siteCondition(sql, 'o.site', siteFilter)}` : sql``}
      group by upper(p.currency), s.workspace_id`
      : []
    mrr = {}
    for (const row of paid) mrr[row.currency] = (mrr[row.currency] ?? 0) + row.mrr
    paidCount = new Set(paid.map((row) => row.workspace_id)).size
  }
  const flows =
    known?.flows ??
    (await flowsByDay(sql, day, addDays(day, 1), siteFilter)).get(day) ??
    emptyFlows()
  const digest =
    known?.digest ?? (await populationDigests(sql, day, day, siteFilter)).get(day) ?? null
  const values = flowColumns(flows)
  if (target) {
    const [result] = await sql`
      insert into metrics_daily_site (day,site,registrations,total_users,total_workspaces,paid_workspaces,snapshot_workspaces,snapshot_paid_workspaces,
        mrr_by_currency,credits_consumed,daily_grant_count,daily_grant_credits,overage_absorbed,overage_by_model,
        text_completed,text_failed,text_aborted,media_succeeded,media_failed,revenue_one_time,
        revenue_subscription,refunds_one_time,refunds_subscription,paying_users,credits_granted,
        metrics_version,population_digest,data_through,computed_at)
      values (${day},${target.siteKey},${values.registrations},${values.total_users},${values.total_workspaces},
        ${paidCount},${snapshot ? values.total_workspaces : 0},${paidCount},${JSON.stringify(mrr)}::text::jsonb,${String(values.credits_consumed)}::bigint,
        ${values.daily_grant_count},${String(values.daily_grant_credits)}::bigint,${String(values.overage_absorbed)}::bigint,${exactJson(values.overage_by_model)}::text::jsonb,
        ${values.text_completed},${values.text_failed},${values.text_aborted},
        ${values.media_succeeded},${values.media_failed},${JSON.stringify(values.revenue_one_time)}::text::jsonb,
        ${JSON.stringify(values.revenue_subscription)}::text::jsonb,${JSON.stringify(values.refunds_one_time)}::text::jsonb,
        ${JSON.stringify(values.refunds_subscription)}::text::jsonb,${values.paying_users},${String(values.credits_granted)}::bigint,
        ${METRICS_VERSION},${digest},${end.toISOString()},now())
      on conflict (day, site) do update set ${
        snapshot
          ? sql`paid_workspaces=excluded.paid_workspaces,snapshot_workspaces=excluded.snapshot_workspaces,
        snapshot_paid_workspaces=excluded.snapshot_paid_workspaces,mrr_by_currency=excluded.mrr_by_currency,`
          : keepSnapshotWorkspaces(sql, 'metrics_daily_site')
      }
        ${sql.unsafe(recomputedSet('metrics_daily_site', 'excluded'))}${
          snapshot
            ? sql`,data_through=excluded.data_through,
        computed_at=excluded.computed_at`
            : sql``
        } returning *`
    return result
  }
  const [result] = await sql`
    insert into metrics_daily (day,registrations,total_users,total_workspaces,paid_workspaces,snapshot_workspaces,snapshot_paid_workspaces,
      mrr_by_currency,credits_consumed,daily_grant_count,daily_grant_credits,overage_absorbed,overage_by_model,
      text_completed,text_failed,text_aborted,media_succeeded,media_failed,revenue_one_time,
      revenue_subscription,refunds_one_time,refunds_subscription,paying_users,credits_granted,
      metrics_version,population_digest,data_through,computed_at)
    values (${day},${values.registrations},${values.total_users},${values.total_workspaces},
      ${paidCount},${snapshot ? values.total_workspaces : 0},${paidCount},${JSON.stringify(mrr)}::text::jsonb,${String(values.credits_consumed)}::bigint,
      ${values.daily_grant_count},${String(values.daily_grant_credits)}::bigint,${String(values.overage_absorbed)}::bigint,${exactJson(values.overage_by_model)}::text::jsonb,
      ${values.text_completed},${values.text_failed},${values.text_aborted},
      ${values.media_succeeded},${values.media_failed},${JSON.stringify(values.revenue_one_time)}::text::jsonb,
      ${JSON.stringify(values.revenue_subscription)}::text::jsonb,${JSON.stringify(values.refunds_one_time)}::text::jsonb,
      ${JSON.stringify(values.refunds_subscription)}::text::jsonb,${values.paying_users},${String(values.credits_granted)}::bigint,
      ${METRICS_VERSION},${digest},${end.toISOString()},now())
    on conflict (day) do update set ${
      snapshot
        ? sql`paid_workspaces=excluded.paid_workspaces,snapshot_workspaces=excluded.snapshot_workspaces,
      snapshot_paid_workspaces=excluded.snapshot_paid_workspaces,mrr_by_currency=excluded.mrr_by_currency,`
        : keepSnapshotWorkspaces(sql, 'metrics_daily')
    }
      ${sql.unsafe(recomputedSet('metrics_daily', 'excluded'))}${
        snapshot
          ? sql`,data_through=excluded.data_through,
      computed_at=excluded.computed_at`
          : sql``
      } returning *`
  return result
}

/**
 * 区间 [from, to] 各 UTC 日的行状态；缺行只在第一个用户（分站含首个空间）注册之后的天可补。行过期：版本旧，或
 * 名单摘要与现算的不同（含为空），即算这一行之后有账号被标记、取消或管理员身份变了（决策 3）。
 */
async function rowsIn(
  sql: Sql,
  from: string,
  to: string,
  digests: Map<string, string>,
  target?: SiteMetricsTarget,
) {
  const rows = target
    ? await sql<
        { day: string; version: number | null; digest: string | null; firstUser: string | null }[]
      >`
        select to_char(d, 'YYYY-MM-DD') as day, m.metrics_version as version, m.population_digest as digest,
          least(
            (select to_char(min(u.created_at at time zone 'UTC'), 'YYYY-MM-DD') from "user" u
              where ${siteCondition(sql, 'u.site', target.filter)}),
            (select to_char(min(o.created_at at time zone 'UTC'), 'YYYY-MM-DD') from organization o
              where ${siteCondition(sql, 'o.site', target.filter)})
          ) as "firstUser"
        from generate_series(${from}::timestamp, ${to}::timestamp, interval '1 day') as g(d)
        left join metrics_daily_site m on m.day = g.d::date and m.site = ${target.siteKey}
        order by 1`
    : await sql<
        { day: string; version: number | null; digest: string | null; firstUser: string | null }[]
      >`
        select to_char(d, 'YYYY-MM-DD') as day, m.metrics_version as version, m.population_digest as digest,
          (select to_char(min(created_at at time zone 'UTC'), 'YYYY-MM-DD') from "user") as "firstUser"
        from generate_series(${from}::timestamp, ${to}::timestamp, interval '1 day') as g(d)
        left join metrics_daily m on m.day = g.d::date order by 1`
  return rows.map((row) => ({
    day: row.day,
    missing: row.version === null,
    stale:
      row.version === null ||
      row.version < METRICS_VERSION ||
      row.digest !== (digests.get(row.day) ?? null),
    eligible:
      row.version !== null ||
      (!target?.existingOnly && row.firstUser !== null && row.day >= row.firstUser),
  }))
}

type DayRow = Awaited<ReturnType<typeof rowsIn>>[number]

/**
 * 把同一快照里算好的可重算列与名单摘要写回选中的天：已有行一条语句更新（不动 MRR、付费空间等快照
 * 与原汇总时间，决策 2）；缺行按补缺插入，直接用已算好的值（含全零），不再逐日查询。
 * jsonb 参数一律写成 JSON.stringify(…)::text::jsonb：参数按文本绑定，不经驱动的 json 序列化，
 * 经 createDb（Drizzle 把 json 序列化改成原样传递）与裸 postgres 客户端（会再编码一次）写入结果相同。
 * 不用 sql.json：经 createDb 时对象会原样传给驱动而报错。
 */
async function writeFlows(
  sql: Sql,
  rows: DayRow[],
  flows: Map<string, Flows>,
  digests: Map<string, string>,
  target?: SiteMetricsTarget,
) {
  const existing = rows.filter((row) => !row.missing)
  const missing = rows.filter((row) => row.missing)
  if (existing.length) {
    const payload = exactJson(
      existing.map(({ day }) => ({
        day,
        ...flowColumns(flows.get(day) ?? emptyFlows()),
        population_digest: digests.get(day) ?? null,
      })),
    )
    if (target) {
      await sql`
        update metrics_daily_site m set ${keepSnapshotWorkspaces(sql, 'm')}
          ${sql.unsafe(recomputedSet('m', 'v'))}
        from jsonb_to_recordset(${payload}::text::jsonb) as v(day date, registrations int, total_users int, total_workspaces int,
          credits_consumed bigint, daily_grant_count int, daily_grant_credits bigint, overage_absorbed bigint,
          overage_by_model jsonb, text_completed int, text_failed int, text_aborted int,
          media_succeeded int, media_failed int, revenue_one_time jsonb,
          revenue_subscription jsonb, refunds_one_time jsonb, refunds_subscription jsonb,
          paying_users int, credits_granted bigint, population_digest text)
        where m.day = v.day and m.site = ${target.siteKey}`
    } else {
      await sql`
        update metrics_daily m set ${keepSnapshotWorkspaces(sql, 'm')}
          ${sql.unsafe(recomputedSet('m', 'v'))}
        from jsonb_to_recordset(${payload}::text::jsonb) as v(day date, registrations int, total_users int, total_workspaces int,
          credits_consumed bigint, daily_grant_count int, daily_grant_credits bigint, overage_absorbed bigint,
          overage_by_model jsonb, text_completed int, text_failed int, text_aborted int,
          media_succeeded int, media_failed int, revenue_one_time jsonb,
          revenue_subscription jsonb, refunds_one_time jsonb, refunds_subscription jsonb,
          paying_users int, credits_granted bigint, population_digest text)
        where m.day = v.day`
    }
  }
  for (const row of missing)
    await summarizeIn(
      sql,
      row.day,
      false,
      {
        flows: flows.get(row.day) ?? emptyFlows(),
        digest: digests.get(row.day) ?? '',
      },
      target,
    )
}

/**
 * 在一个可重复读事务里重算区间 [from, to] 的可重算列：先用同一快照读完整段与名单摘要，再写回已有行、
 * 补第一个用户注册之后的缺行。`snapshotDay` 按正常汇总写全部列，与其余各天共用同一快照；
 * 事务开头锁表，重叠的轮次串行。返回写入的天数。
 */
async function recomputeFlows(
  db: Database,
  fromDay: string,
  toDay: string,
  snapshotDay?: string,
  target?: SiteMetricsTarget,
) {
  return db.$client.begin('isolation level repeatable read', async (sql) => {
    await lockMetricsTable(sql, target)
    const digests = await populationDigests(sql, fromDay, toDay, target?.filter)
    const allRows = await rowsIn(sql, fromDay, toDay, digests, target)
    const snapshotRow = snapshotDay ? allRows.find((row) => row.day === snapshotDay) : undefined
    const writeSnapshot =
      Boolean(snapshotDay) &&
      (!target?.existingOnly || (snapshotRow ? !snapshotRow.missing : false))
    const rows = allRows.filter(
      (row) => row.eligible && (!writeSnapshot || row.day !== snapshotDay),
    )
    if (!writeSnapshot && rows.length === 0) return 0
    const flows = await flowsByDay(sql, fromDay, addDays(toDay, 1), target?.filter)
    if (writeSnapshot && snapshotDay)
      await summarizeIn(
        sql,
        snapshotDay,
        true,
        {
          flows: flows.get(snapshotDay) ?? emptyFlows(),
          digest: digests.get(snapshotDay) ?? '',
        },
        target,
      )
    await writeFlows(sql, rows, flows, digests, target)
    return rows.length + (writeSnapshot ? 1 : 0)
  })
}

/**
 * 汇总日与此前共 METRICS_RECOMPUTE_DAYS 个 UTC 日在同一快照里整段重算：汇总日写全部列（含
 * MRR、付费空间快照），此前各天只写可重算列，重复跑结果相同。迟到的付款、退款与对账差额
 * 都在这段内纠正，无需记录待重算日期。返回写入的天数。
 */
export async function recomputeRecentFlows(db: Database, day: string, target?: SiteMetricsTarget) {
  dayBounds(day)
  return recomputeFlows(db, addDays(day, 1 - METRICS_RECOMPUTE_DAYS), day, day, target)
}

/**
 * 补算：近 90 天内过期（版本较旧或不计入名单变了）或缺行的天，最早优先、每轮最多
 * METRICS_BACKFILL_CAP 天（决策 2）。缺行只补第一个用户注册之后的天，新站不会凭空多出空白历史。
 * 整轮先过时间防护：数据库时钟与应用时钟相差过大时本轮不补。返回本轮补算的天数。
 */
export async function backfillDailyMetrics(
  db: Database,
  day: string,
  appNow = new Date(),
  target?: SiteMetricsTarget,
) {
  const verdict = checkBulkJobTime({ appNow, dbNow: (await probeBulkJob(db)).dbNow })
  if (!verdict.ok) {
    log.warn('cron.metrics-daily.backfill_skipped', { reason: verdict.reason })
    return 0
  }
  dayBounds(day)
  // 锁表后在同一快照里选候选：与并发的轮次串行，选中的天写入前不会被别的轮次改成新版本。
  // 选中的天（最多 METRICS_BACKFILL_CAP 个）从最早到最晚一段一次聚合，不逐日查询。
  const { picked, left } = await db.$client.begin(
    'isolation level repeatable read',
    async (sql) => {
      await lockMetricsTable(sql, target)
      const from = addDays(day, 1 - METRICS_WINDOW_DAYS)
      const digests = await populationDigests(sql, from, day, target?.filter)
      const stale = (await rowsIn(sql, from, day, digests, target)).filter(
        (row) => row.eligible && row.stale,
      )
      const picked = stale.slice(0, METRICS_BACKFILL_CAP)
      const left = stale.length - picked.length
      const first = picked[0]?.day
      const last = picked.at(-1)?.day
      if (!first || !last) return { picked, left }
      await writeFlows(
        sql,
        picked,
        await flowsByDay(sql, first, addDays(last, 1), target?.filter),
        digests,
        target,
      )
      return { picked, left }
    },
  )
  if (left > 0) log.warn('job.cap_reached', { job: 'metrics-daily', cap: METRICS_BACKFILL_CAP })
  return picked.length
}

/**
 * 漏斗（决策 1）：近 180 天每个注册日的计入统计的用户中，截至汇总日结束有过成功生成（图片 / 视频任务、
 * 文字回复或 Agent 回合）与有过净实付的人数。各注册日人群互斥，区间可直接相加；
 * 覆盖 90 天的上一段，概况比较上期付费转化时两段用同一截止时间。刷新过的行把 funnel_through
 * 记为本次截止时间，概况据此区分「刷新过且为 0」与「从没刷新」。
 * 行上的注册数是分母：只有它的名单摘要与本次快照的相同、人数也与本次人群相同时，才写 funnel_digest
 * 证明分子分母同口径；否则记空，概况按缺值处理（近 90 天以前的行不重算，名单变过就不再可比）。
 * 激活（「至今」生成过的人数）只在原有的重算范围内按现有数据重算并覆盖：近 35 天的注册日，以及近 90 天内
 * 上次核实后名单或行上数字变了（核实标记对不上，即过期要补算）的天；近 90 天以前的注册日不再补算，
 * 保留历史值，名单不符时核实标记为空、概况按缺值处理。
 * 内容清理后重算可能变少，是写进口径说明的已知限制。付款人数来自不删的付款记录，每晚整段刷新。
 */
export async function refreshCohortFunnel(db: Database, day: string, target?: SiteMetricsTarget) {
  const { end } = dayBounds(day)
  const windowStart = dayBounds(addDays(day, 1 - METRICS_FUNNEL_DAYS)).start
  const to = end.toISOString()
  const siteFilter = target?.filter
  await db.$client.begin('isolation level repeatable read', async (sql) => {
    await lockMetricsTable(sql, target)
    const digests = await populationDigests(
      sql,
      windowStart.toISOString().slice(0, 10),
      day,
      siteFilter,
    )
    const uCond = siteFilter ? sql`and ${siteCondition(sql, 'u.site', siteFilter)}` : sql``
    const digestsJson = JSON.stringify(
      [...digests].map(([date, digest]) => ({ day: date, digest })),
    )
    const recomputeFrom = addDays(day, 1 - METRICS_RECOMPUTE_DAYS)
    const windowFrom = addDays(day, 1 - METRICS_WINDOW_DAYS)
    if (target) {
      // 同期群人群按 u.site 归站、剔除名单全局统一；激活与付款按该用户的全部已计入活动核算（不限空间站点）
      await sql`
        with ${populationCtes(sql)}, digests as (
          select * from jsonb_to_recordset(${digestsJson}::text::jsonb) as d(day date, digest text)
        ), cohort as (
          select u.id, (u.created_at at time zone 'UTC')::date as day from "user" u
          where u.created_at >= ${windowStart.toISOString()} and u.created_at < ${to}
            and u.id not in (select id from x_users) ${uCond}
        ), payers as (
          select distinct x.payer from (${netPayers(sql)} and p.paid_at < ${to}) x
        ), counts as (
          select c.day, count(*)::int as size,
            count(*) filter (where
              exists (select 1 from ai_task t where t.user_id = c.id and t.status = 'succeeded'
                and coalesce(t.finished_at, t.updated_at) < ${to})
              or exists (select 1 from ai_agent_turn a where a.user_id = c.id and a.status = 'completed'
                and a.updated_at < ${to})
              or exists (select 1 from ai_conversation v join ai_message m on m.conversation_id = v.id
                where v.user_id = c.id and m.role = 'assistant' and m.status = 'completed'
                  and m.updated_at < ${to}))::int as activated,
            count(*) filter (where c.id in (select payer from payers))::int as paid
          from cohort c group by c.day
        )
        update metrics_daily_site m
        set cohort_activated = case when m.day >= ${recomputeFrom}::date
            or (m.day >= ${windowFrom}::date
              and m.funnel_digest is distinct from d.digest || ':' || ${sql.unsafe(funnelCheckText('m'))})
            then coalesce(c.activated, 0) else m.cohort_activated end,
          cohort_paid = coalesce(c.paid, 0), funnel_through = ${to},
          funnel_digest = case when m.population_digest = d.digest and m.registrations = coalesce(c.size, 0)
            then d.digest end
        from digests d left join counts c on c.day = d.day
        where m.day = d.day and m.site = ${target.siteKey}`
      await sql`
        update metrics_daily_site m set funnel_digest = m.funnel_digest || ':' || ${sql.unsafe(funnelCheckText('m'))}
        where m.site = ${target.siteKey} and m.funnel_digest is not null and m.funnel_through = ${to}
          and m.day >= ${windowStart.toISOString().slice(0, 10)}::date and m.day <= ${day}::date`
      return
    }
    await sql`
      with ${populationCtes(sql)}, digests as (
        select * from jsonb_to_recordset(${digestsJson}::text::jsonb) as d(day date, digest text)
      ), cohort as (
        select u.id, (u.created_at at time zone 'UTC')::date as day from "user" u
        where u.created_at >= ${windowStart.toISOString()} and u.created_at < ${to}
          and u.id not in (select id from x_users)
      ), payers as (
        select distinct x.payer from (${netPayers(sql)} and p.paid_at < ${to}) x
      ), counts as (
        select c.day, count(*)::int as size,
          count(*) filter (where
            exists (select 1 from ai_task t where t.user_id = c.id and t.status = 'succeeded'
              and coalesce(t.finished_at, t.updated_at) < ${to})
            or exists (select 1 from ai_agent_turn a where a.user_id = c.id and a.status = 'completed'
              and a.updated_at < ${to})
            or exists (select 1 from ai_conversation v join ai_message m on m.conversation_id = v.id
              where v.user_id = c.id and m.role = 'assistant' and m.status = 'completed'
                and m.updated_at < ${to}))::int as activated,
          count(*) filter (where c.id in (select payer from payers))::int as paid
        from cohort c group by c.day
      )
      update metrics_daily m
      set cohort_activated = case when m.day >= ${recomputeFrom}::date
          or (m.day >= ${windowFrom}::date
            and m.funnel_digest is distinct from d.digest || ':' || ${sql.unsafe(funnelCheckText('m'))})
          then coalesce(c.activated, 0) else m.cohort_activated end,
        cohort_paid = coalesce(c.paid, 0), funnel_through = ${to},
        funnel_digest = case when m.population_digest = d.digest and m.registrations = coalesce(c.size, 0)
          then d.digest end
      from digests d left join counts c on c.day = d.day
      where m.day = d.day`
    // 校验值按写好的数字算，须在上一条更新之后
    await sql`
      update metrics_daily m set funnel_digest = m.funnel_digest || ':' || ${sql.unsafe(funnelCheckText('m'))}
      where m.funnel_digest is not null and m.funnel_through = ${to}
        and m.day >= ${windowStart.toISOString().slice(0, 10)}::date and m.day <= ${day}::date`
  })
}

/**
 * 按周留存（决策 1）：近 12 个 ISO 注册周（周一起，UTC）计入统计的用户中第 1–4 周仍活跃的人数。
 * 活跃 = 该周有媒体任务、用户发出的消息、Agent 回合或积分消耗任一记录；未过完的周不写行。
 * 每一格对应已过完的活动周，数据到时就定了：名单与注册人数都没变时不改写人数，内容清理不会抹掉；
 * 名单变了才按现有数据重算并覆盖，已清理的内容补不回来（已知限制）。
 * 事务首句锁表（SHARE ROW EXCLUSIVE），避免两轮并发可重复读写入同一周行时报 40001。
 */
export async function refreshCohortRetention(
  db: Database,
  day: string,
  target?: SiteMetricsTarget,
) {
  const { end } = dayBounds(day)
  const to = end.toISOString()
  const siteFilter = target?.filter
  await db.$client.begin('isolation level repeatable read', async (sql) => {
    await lockCohortTable(sql, target)
    // 日期与时间比较按 UTC，避免会话时区把周边界挪动
    await sql`set local time zone 'UTC'`
    const digests = await populationDigests(
      sql,
      addDays(day, -7 * METRICS_COHORT_WEEKS),
      day,
      siteFilter,
    )
    const digestsJson = JSON.stringify(
      [...digests].map(([date, digest]) => ({ day: date, digest })),
    )
    const uCond = siteFilter ? sql`and ${siteCondition(sql, 'u.site', siteFilter)}` : sql``
    if (target) {
      if (target.existingOnly) {
        await sql`
          with digests as (
            select * from jsonb_to_recordset(${digestsJson}::text::jsonb) as d(day date, digest text)
          ), weeks as (
            select generate_series(date_trunc('week', ${day}::date) - ${METRICS_COHORT_WEEKS - 1} * interval '7 day',
              date_trunc('week', ${day}::date), interval '7 day')::date as week
          ), cells as (
            select w.week, k.offset_ as week_offset
            from weeks w cross join generate_series(1, 4) as k(offset_)
            where (w.week + 7 * (k.offset_ + 1))::timestamptz <= ${to}::timestamptz
          )
          update metrics_cohort_weekly_site m
          set cohort_size = 0, retained = 0, population_digest = d.digest, data_through = ${to}, computed_at = now()
          from cells left join digests d on d.day = cells.week + 6
          where m.site = ${target.siteKey} and m.cohort_week = cells.week and m.week_offset = cells.week_offset`
        return
      }
      await sql`
        with digests as (
          select * from jsonb_to_recordset(${digestsJson}::text::jsonb) as d(day date, digest text)
        ), weeks as (
          select generate_series(date_trunc('week', ${day}::date) - ${METRICS_COHORT_WEEKS - 1} * interval '7 day',
            date_trunc('week', ${day}::date), interval '7 day')::date as week
        ), cells as (
          select w.week, k.offset_ as week_offset
          from weeks w cross join generate_series(1, 4) as k(offset_)
          where (w.week + 7 * (k.offset_ + 1))::timestamptz <= ${to}::timestamptz
        ), ${populationCtes(sql)}, cohort as (
          select u.id, date_trunc('week', u.created_at)::date as week from "user" u
          where u.created_at >= (select min(week) from weeks)::timestamptz
            and u.created_at < ((select max(week) from weeks) + 7)::timestamptz
            and u.id not in (select id from x_users) ${uCond}
        ), bounds as (
          select ((select min(week) from weeks) + 7)::timestamptz as lo, ${to}::timestamptz as hi
        ), activity as (
          -- 留存活动按用户的全部已计入活动核算，不限定活动所在空间站点
          select t.user_id, date_trunc('week', t.created_at)::date as week from ai_task t, bounds b
            where t.created_at >= b.lo and t.created_at < b.hi
          union
          select a.user_id, date_trunc('week', a.created_at)::date from ai_agent_turn a, bounds b
            where a.created_at >= b.lo and a.created_at < b.hi
          union
          select v.user_id, date_trunc('week', m.created_at)::date
            from ai_message m join ai_conversation v on v.id = m.conversation_id, bounds b
            where m.role = 'user' and m.created_at >= b.lo and m.created_at < b.hi
          union
          select l.user_id, date_trunc('week', l.created_at)::date from credit_ledger l, bounds b
            where l.type = 'consume' and l.user_id is not null and l.created_at >= b.lo and l.created_at < b.hi
        ), sizes as (
          select week, count(*)::int as size from cohort group by week
        ), retained as (
          select c.week, ((a.week - c.week) / 7)::int as week_offset, count(distinct c.id)::int as retained
          from cohort c join activity a on a.user_id = c.id
          where a.week > c.week and a.week <= c.week + 28
          group by 1, 2
        )
        insert into metrics_cohort_weekly_site as m
          (cohort_week, week_offset, site, cohort_size, retained, population_digest, data_through, computed_at)
        select cells.week, cells.week_offset, ${target.siteKey}, coalesce(s.size, 0), coalesce(r.retained, 0), d.digest, ${to}, now()
        from cells left join sizes s on s.week = cells.week
          left join digests d on d.day = cells.week + 6
          left join retained r on r.week = cells.week and r.week_offset = cells.week_offset
        on conflict (cohort_week, week_offset, site) do update set cohort_size = excluded.cohort_size,
          retained = case when m.population_digest = excluded.population_digest and m.cohort_size = excluded.cohort_size
            then m.retained else excluded.retained end,
          population_digest = excluded.population_digest, data_through = excluded.data_through,
          computed_at = excluded.computed_at`
      return
    }
    await sql`
      with digests as (
        select * from jsonb_to_recordset(${digestsJson}::text::jsonb) as d(day date, digest text)
      ), weeks as (
        select generate_series(date_trunc('week', ${day}::date) - ${METRICS_COHORT_WEEKS - 1} * interval '7 day',
          date_trunc('week', ${day}::date), interval '7 day')::date as week
      ), cells as (
        select w.week, k.offset_ as week_offset
        from weeks w cross join generate_series(1, 4) as k(offset_)
        where (w.week + 7 * (k.offset_ + 1))::timestamptz <= ${to}::timestamptz
      ), ${populationCtes(sql)}, cohort as (
        select u.id, date_trunc('week', u.created_at)::date as week from "user" u
        where u.created_at >= (select min(week) from weeks)::timestamptz
          and u.created_at < ((select max(week) from weeks) + 7)::timestamptz
          and u.id not in (select id from x_users)
      ), bounds as (
        select ((select min(week) from weeks) + 7)::timestamptz as lo, ${to}::timestamptz as hi
      ), activity as (
        -- 四种活动先在有界时间内按用户与 UTC 周去重，每张明细表只扫一次
        select t.user_id, date_trunc('week', t.created_at)::date as week from ai_task t, bounds b
          where t.created_at >= b.lo and t.created_at < b.hi
        union
        select a.user_id, date_trunc('week', a.created_at)::date from ai_agent_turn a, bounds b
          where a.created_at >= b.lo and a.created_at < b.hi
        union
        select v.user_id, date_trunc('week', m.created_at)::date
          from ai_message m join ai_conversation v on v.id = m.conversation_id, bounds b
          where m.role = 'user' and m.created_at >= b.lo and m.created_at < b.hi
        union
        select l.user_id, date_trunc('week', l.created_at)::date from credit_ledger l, bounds b
          where l.type = 'consume' and l.user_id is not null and l.created_at >= b.lo and l.created_at < b.hi
      ), sizes as (
        select week, count(*)::int as size from cohort group by week
      ), retained as (
        select c.week, ((a.week - c.week) / 7)::int as week_offset, count(distinct c.id)::int as retained
        from cohort c join activity a on a.user_id = c.id
        where a.week > c.week and a.week <= c.week + 28
        group by 1, 2
      )
      insert into metrics_cohort_weekly as m
        (cohort_week, week_offset, cohort_size, retained, population_digest, data_through, computed_at)
      select cells.week, cells.week_offset, coalesce(s.size, 0), coalesce(r.retained, 0), d.digest, ${to}, now()
      from cells left join sizes s on s.week = cells.week
        left join digests d on d.day = cells.week + 6
        left join retained r on r.week = cells.week and r.week_offset = cells.week_offset
      on conflict (cohort_week, week_offset) do update set cohort_size = excluded.cohort_size,
        retained = case when m.population_digest = excluded.population_digest and m.cohort_size = excluded.cohort_size
          then m.retained else excluded.retained end,
        population_digest = excluded.population_digest, data_through = excluded.data_through,
        computed_at = excluded.computed_at`
  })
}

/** 批量读取多站在区间 [from, to] 的已有行状态与各站首个归属日（单次分组查询） */
async function rowsInBySite(
  sql: Sql,
  from: string,
  to: string,
  knownSites: readonly string[],
  targets: readonly SiteMetricsTarget[],
  digestsBySite: Map<string, Map<string, string>>,
): Promise<Map<string, DayRow[]>> {
  const siteKeys = targets.map((t) => t.siteKey)
  const uBucket = siteBucket(sql, 'u.site', knownSites)
  const oBucket = siteBucket(sql, 'o.site', knownSites)
  const [existingRows, firstUserRows, firstOrgRows] = await Promise.all([
    sql<{ site: string; day: string; version: number; digest: string | null }[]>`
      select site, to_char(day, 'YYYY-MM-DD') as day, metrics_version as version,
        population_digest as digest
      from metrics_daily_site
      where site in ${sql(siteKeys)} and day >= ${from}::date and day <= ${to}::date`,
    sql<{ site: string; firstDay: string }[]>`
      select ${uBucket} as site, to_char(min(u.created_at at time zone 'UTC'), 'YYYY-MM-DD') as "firstDay"
      from "user" u group by 1`,
    sql<{ site: string; firstDay: string }[]>`
      select ${oBucket} as site, to_char(min(o.created_at at time zone 'UTC'), 'YYYY-MM-DD') as "firstDay"
      from organization o group by 1`,
  ])
  const existingMap = new Map<string, Map<string, { version: number; digest: string | null }>>()
  for (const row of existingRows) {
    let byDay = existingMap.get(row.site)
    if (!byDay) {
      byDay = new Map()
      existingMap.set(row.site, byDay)
    }
    byDay.set(row.day, { version: row.version, digest: row.digest })
  }
  const firstBySite = new Map<string, string>()
  for (const row of [...firstUserRows, ...firstOrgRows]) {
    if (!row.firstDay) continue
    const prev = firstBySite.get(row.site)
    if (!prev || row.firstDay < prev) firstBySite.set(row.site, row.firstDay)
  }
  const days: string[] = []
  for (let d = from; d <= to; d = addDays(d, 1)) days.push(d)

  const out = new Map<string, DayRow[]>()
  for (const target of targets) {
    const byDay = existingMap.get(target.siteKey)
    const digests = digestsBySite.get(target.siteKey) ?? new Map<string, string>()
    const firstUser = firstBySite.get(target.siteKey) ?? null
    out.set(
      target.siteKey,
      days.map((day) => {
        const existing = byDay?.get(day)
        const version = existing?.version ?? null
        const digest = existing?.digest ?? null
        return {
          day,
          missing: version === null,
          stale:
            version === null || version < METRICS_VERSION || digest !== (digests.get(day) ?? null),
          eligible:
            version !== null || (!target.existingOnly && firstUser !== null && day >= firstUser),
        }
      }),
    )
  }
  return out
}

/** 多站近 35 天按站分组重算（含当日 MRR 快照），单事务持分站表锁并按活跃站点写回 */
async function recomputeRecentFlowsMultiSite(
  db: Database,
  day: string,
  knownSites: readonly string[],
  targets: readonly SiteMetricsTarget[],
  includeUnassigned: boolean,
) {
  dayBounds(day)
  const fromDay = addDays(day, 1 - METRICS_RECOMPUTE_DAYS)
  return db.$client.begin('isolation level repeatable read', async (sql) => {
    await lockMetricsDailySite(sql)
    const digestsBySite = await populationDigestsBySite(
      sql,
      fromDay,
      day,
      knownSites,
      includeUnassigned,
    )
    const rowsBySite = await rowsInBySite(sql, fromDay, day, knownSites, targets, digestsBySite)
    const plans = targets.map((target) => {
      const allRows = rowsBySite.get(target.siteKey) ?? []
      const snapshotRow = allRows.find((row) => row.day === day)
      const writeSnapshot = !target.existingOnly || (snapshotRow ? !snapshotRow.missing : false)
      const rows = allRows.filter((row) => row.eligible && (!writeSnapshot || row.day !== day))
      return { target, writeSnapshot, rows }
    })
    const active = plans.filter((p) => p.writeSnapshot || p.rows.length > 0)
    if (active.length === 0) return 0
    const [flowsBySite, mrrBySite] = await Promise.all([
      flowsByDayGroupedBySite(
        sql,
        fromDay,
        addDays(day, 1),
        knownSites,
        active.map((p) => p.target.siteKey),
      ),
      mrrSnapshotGroupedBySite(sql, day, knownSites),
    ])
    let totalWritten = 0
    for (const { target, writeSnapshot, rows } of active) {
      const flows = flowsBySite.get(target.siteKey) ?? new Map<string, Flows>()
      const digests = digestsBySite.get(target.siteKey) ?? new Map<string, string>()
      if (writeSnapshot) {
        const snap = mrrBySite.get(target.siteKey) ?? { mrr: {}, paidCount: 0 }
        await summarizeIn(
          sql,
          day,
          true,
          {
            flows: flows.get(day) ?? emptyFlows(),
            digest: digests.get(day) ?? '',
            mrr: snap.mrr,
            paidCount: snap.paidCount,
          },
          target,
        )
      }
      await writeFlows(sql, rows, flows, digests, target)
      totalWritten += rows.length + (writeSnapshot ? 1 : 0)
    }
    return totalWritten
  })
}

/** 多站近 90 天过期/缺行补算：每作用域最早优先上限 METRICS_BACKFILL_CAP，并集区间按站分组聚合后按站点写回 */
async function backfillDailyMetricsMultiSite(
  db: Database,
  day: string,
  appNow: Date,
  knownSites: readonly string[],
  targets: readonly SiteMetricsTarget[],
  includeUnassigned: boolean,
) {
  const verdict = checkBulkJobTime({ appNow, dbNow: (await probeBulkJob(db)).dbNow })
  if (!verdict.ok) {
    log.warn('cron.metrics-daily.backfill_skipped', { reason: verdict.reason })
    return 0
  }
  dayBounds(day)
  const from = addDays(day, 1 - METRICS_WINDOW_DAYS)
  const { totalPicked, anyLeft } = await db.$client.begin(
    'isolation level repeatable read',
    async (sql) => {
      await lockMetricsDailySite(sql)
      const digestsBySite = await populationDigestsBySite(
        sql,
        from,
        day,
        knownSites,
        includeUnassigned,
      )
      const rowsBySite = await rowsInBySite(sql, from, day, knownSites, targets, digestsBySite)
      const pickedByTarget: { target: SiteMetricsTarget; picked: DayRow[] }[] = []
      let minDay: string | null = null
      let maxDay: string | null = null
      let anyLeft = false
      for (const target of targets) {
        const stale = (rowsBySite.get(target.siteKey) ?? []).filter(
          (row) => row.eligible && row.stale,
        )
        const picked = stale.slice(0, METRICS_BACKFILL_CAP)
        if (stale.length > picked.length) anyLeft = true
        if (picked.length === 0) continue
        pickedByTarget.push({ target, picked })
        const first = picked[0]?.day
        const last = picked.at(-1)?.day
        if (first && (!minDay || first < minDay)) minDay = first
        if (last && (!maxDay || last > maxDay)) maxDay = last
      }
      if (!minDay || !maxDay || pickedByTarget.length === 0) {
        return { totalPicked: 0, anyLeft }
      }
      const flowsBySite = await flowsByDayGroupedBySite(
        sql,
        minDay,
        addDays(maxDay, 1),
        knownSites,
        pickedByTarget.map((p) => p.target.siteKey),
      )
      let totalPicked = 0
      for (const { target, picked } of pickedByTarget) {
        const flows = flowsBySite.get(target.siteKey) ?? new Map<string, Flows>()
        const digests = digestsBySite.get(target.siteKey) ?? new Map<string, string>()
        await writeFlows(sql, picked, flows, digests, target)
        totalPicked += picked.length
      }
      return { totalPicked, anyLeft }
    },
  )
  if (anyLeft) log.warn('job.cap_reached', { job: 'metrics-daily', cap: METRICS_BACKFILL_CAP })
  return totalPicked
}

/** 多站单次分组扫描刷新 180 天漏斗（同期群按 u.site 归站，激活与付款按用户全局已计入活动核算） */
async function refreshCohortFunnelMultiSite(
  db: Database,
  day: string,
  knownSites: readonly string[],
  targets: readonly SiteMetricsTarget[],
  includeUnassigned: boolean,
) {
  const { end } = dayBounds(day)
  const windowStart = dayBounds(addDays(day, 1 - METRICS_FUNNEL_DAYS)).start
  const from = windowStart.toISOString().slice(0, 10)
  const to = end.toISOString()
  const siteKeys = targets.map((t) => t.siteKey)
  await db.$client.begin('isolation level repeatable read', async (sql) => {
    await lockMetricsDailySite(sql)
    const digestsBySite = await populationDigestsBySite(
      sql,
      from,
      day,
      knownSites,
      includeUnassigned,
    )
    const digestRows: { site: string; day: string; digest: string }[] = []
    for (const siteKey of siteKeys) {
      for (const [date, digest] of digestsBySite.get(siteKey) ?? []) {
        digestRows.push({ site: siteKey, day: date, digest })
      }
    }
    const digestsJson = JSON.stringify(digestRows)
    const recomputeFrom = addDays(day, 1 - METRICS_RECOMPUTE_DAYS)
    const windowFrom = addDays(day, 1 - METRICS_WINDOW_DAYS)
    const uBucket = siteBucket(sql, 'u.site', knownSites)
    await sql`
      with ${populationCtes(sql)}, digests as (
        select * from jsonb_to_recordset(${digestsJson}::text::jsonb) as d(site text, day date, digest text)
      ), cohort as (
        select u.id, ${uBucket} as site, (u.created_at at time zone 'UTC')::date as day
        from "user" u
        where u.created_at >= ${windowStart.toISOString()} and u.created_at < ${to}
          and u.id not in (select id from x_users)
      ), payers as (
        select distinct x.payer from (${netPayers(sql)} and p.paid_at < ${to}) x
      ), counts as (
        select c.site, c.day, count(*)::int as size,
          count(*) filter (where
            exists (select 1 from ai_task t where t.user_id = c.id and t.status = 'succeeded'
              and coalesce(t.finished_at, t.updated_at) < ${to})
            or exists (select 1 from ai_agent_turn a where a.user_id = c.id and a.status = 'completed'
              and a.updated_at < ${to})
            or exists (select 1 from ai_conversation v join ai_message m on m.conversation_id = v.id
              where v.user_id = c.id and m.role = 'assistant' and m.status = 'completed'
                and m.updated_at < ${to}))::int as activated,
          count(*) filter (where c.id in (select payer from payers))::int as paid
        from cohort c group by 1, 2
      )
      update metrics_daily_site m
      set cohort_activated = case when m.day >= ${recomputeFrom}::date
          or (m.day >= ${windowFrom}::date
            and m.funnel_digest is distinct from d.digest || ':' || ${sql.unsafe(funnelCheckText('m'))})
          then coalesce(c.activated, 0) else m.cohort_activated end,
        cohort_paid = coalesce(c.paid, 0), funnel_through = ${to},
        funnel_digest = case when m.population_digest = d.digest and m.registrations = coalesce(c.size, 0)
          then d.digest end
      from digests d left join counts c on c.site = d.site and c.day = d.day
      where m.site = d.site and m.day = d.day`
    await sql`
      update metrics_daily_site m set funnel_digest = m.funnel_digest || ':' || ${sql.unsafe(funnelCheckText('m'))}
      where m.site in ${sql(siteKeys)} and m.funnel_digest is not null and m.funnel_through = ${to}
        and m.day >= ${from}::date and m.day <= ${day}::date`
  })
}

/** 多站单次分组扫描刷新 12 个注册周留存，事务首句持分站留存表锁防止并发 40001 */
async function refreshCohortRetentionMultiSite(
  db: Database,
  day: string,
  knownSites: readonly string[],
  targets: readonly SiteMetricsTarget[],
  includeUnassigned: boolean,
) {
  const { end } = dayBounds(day)
  const to = end.toISOString()
  const upsertKeys = targets.filter((t) => !t.existingOnly).map((t) => t.siteKey)
  const existingOnlyKeys = targets.filter((t) => t.existingOnly).map((t) => t.siteKey)
  await db.$client.begin('isolation level repeatable read', async (sql) => {
    await lockMetricsCohortWeeklySite(sql)
    await sql`set local time zone 'UTC'`
    const digestsBySite = await populationDigestsBySite(
      sql,
      addDays(day, -7 * METRICS_COHORT_WEEKS),
      day,
      knownSites,
      includeUnassigned,
    )
    if (upsertKeys.length > 0) {
      const digestRows: { site: string; day: string; digest: string }[] = []
      for (const siteKey of upsertKeys) {
        for (const [date, digest] of digestsBySite.get(siteKey) ?? []) {
          digestRows.push({ site: siteKey, day: date, digest })
        }
      }
      const digestsJson = JSON.stringify(digestRows)
      const uBucket = siteBucket(sql, 'u.site', knownSites)
      await sql`
        with digests as (
          select * from jsonb_to_recordset(${digestsJson}::text::jsonb) as d(site text, day date, digest text)
        ), sites as (
          select jsonb_array_elements_text(${JSON.stringify(upsertKeys)}::jsonb) as site
        ), weeks as (
          select generate_series(date_trunc('week', ${day}::date) - ${METRICS_COHORT_WEEKS - 1} * interval '7 day',
            date_trunc('week', ${day}::date), interval '7 day')::date as week
        ), cells as (
          select s.site, w.week, k.offset_ as week_offset
          from sites s cross join weeks w cross join generate_series(1, 4) as k(offset_)
          where (w.week + 7 * (k.offset_ + 1))::timestamptz <= ${to}::timestamptz
        ), ${populationCtes(sql)}, cohort as (
          select u.id, ${uBucket} as site, date_trunc('week', u.created_at)::date as week
          from "user" u
          where u.created_at >= (select min(week) from weeks)::timestamptz
            and u.created_at < ((select max(week) from weeks) + 7)::timestamptz
            and u.id not in (select id from x_users)
        ), bounds as (
          select ((select min(week) from weeks) + 7)::timestamptz as lo, ${to}::timestamptz as hi
        ), activity as (
          select t.user_id, date_trunc('week', t.created_at)::date as week from ai_task t, bounds b
            where t.created_at >= b.lo and t.created_at < b.hi
          union
          select a.user_id, date_trunc('week', a.created_at)::date from ai_agent_turn a, bounds b
            where a.created_at >= b.lo and a.created_at < b.hi
          union
          select v.user_id, date_trunc('week', m.created_at)::date
            from ai_message m join ai_conversation v on v.id = m.conversation_id, bounds b
            where m.role = 'user' and m.created_at >= b.lo and m.created_at < b.hi
          union
          select l.user_id, date_trunc('week', l.created_at)::date from credit_ledger l, bounds b
            where l.type = 'consume' and l.user_id is not null and l.created_at >= b.lo and l.created_at < b.hi
        ), sizes as (
          select site, week, count(*)::int as size from cohort group by 1, 2
        ), retained as (
          select c.site, c.week, ((a.week - c.week) / 7)::int as week_offset, count(distinct c.id)::int as retained
          from cohort c join activity a on a.user_id = c.id
          where a.week > c.week and a.week <= c.week + 28
          group by 1, 2, 3
        )
        insert into metrics_cohort_weekly_site as m
          (cohort_week, week_offset, site, cohort_size, retained, population_digest, data_through, computed_at)
        select cells.week, cells.week_offset, cells.site, coalesce(s.size, 0), coalesce(r.retained, 0), d.digest, ${to}, now()
        from cells
          left join sizes s on s.site = cells.site and s.week = cells.week
          left join digests d on d.site = cells.site and d.day = cells.week + 6
          left join retained r on r.site = cells.site and r.week = cells.week and r.week_offset = cells.week_offset
        on conflict (cohort_week, week_offset, site) do update set cohort_size = excluded.cohort_size,
          retained = case when m.population_digest = excluded.population_digest and m.cohort_size = excluded.cohort_size
            then m.retained else excluded.retained end,
          population_digest = excluded.population_digest, data_through = excluded.data_through,
          computed_at = excluded.computed_at`
    }
    if (existingOnlyKeys.length > 0) {
      const digestRows: { site: string; day: string; digest: string }[] = []
      for (const siteKey of existingOnlyKeys) {
        for (const [date, digest] of digestsBySite.get(siteKey) ?? []) {
          digestRows.push({ site: siteKey, day: date, digest })
        }
      }
      const digestsJson = JSON.stringify(digestRows)
      await sql`
        with digests as (
          select * from jsonb_to_recordset(${digestsJson}::text::jsonb) as d(site text, day date, digest text)
        ), sites as (
          select jsonb_array_elements_text(${JSON.stringify(existingOnlyKeys)}::jsonb) as site
        ), weeks as (
          select generate_series(date_trunc('week', ${day}::date) - ${METRICS_COHORT_WEEKS - 1} * interval '7 day',
            date_trunc('week', ${day}::date), interval '7 day')::date as week
        ), cells as (
          select s.site, w.week, k.offset_ as week_offset
          from sites s cross join weeks w cross join generate_series(1, 4) as k(offset_)
          where (w.week + 7 * (k.offset_ + 1))::timestamptz <= ${to}::timestamptz
        )
        update metrics_cohort_weekly_site m
        set cohort_size = 0, retained = 0, population_digest = d.digest, data_through = ${to}, computed_at = now()
        from cells left join digests d on d.site = cells.site and d.day = cells.week + 6
        where m.site = cells.site and m.cohort_week = cells.week and m.week_offset = cells.week_offset`
    }
  })
}

/**
 * 探测是否存在任何计入统计的未归属数据（覆盖账号、空间及未归属空间上的全部可计入事件表），
 * 以及是否已有需要重算清理的 `__unassigned__` 汇总或留存行。
 */
async function inspectUnassigned(db: Database, day: string, knownSites: readonly string[]) {
  const { end } = dayBounds(day)
  const to = end.toISOString()
  const filter: SiteMetricScope = { kind: 'unassigned', knownSites }
  const sql = db.$client
  const oCond = siteCondition(sql, 'o.site', filter)
  const [row] = await sql<{ hasData: boolean; hasDailyRows: boolean; hasCohortRows: boolean }[]>`
    with ${populationCtes(sql)}
    select
      (exists (
        select 1 from "user" u
        where u.created_at < ${to}
          and ${siteCondition(sql, 'u.site', filter)}
          and u.id not in (select id from x_users)
      ) or exists (
        select 1 from organization o
        where o.created_at < ${to}
          and ${oCond}
          and o.id not in (select id from x_workspaces)
      ) or exists (
        select 1 from credit_ledger l join organization o on o.id = l.workspace_id
        where l.created_at < ${to}
          and (l.type = 'consume' or (l.type in ('grant', 'adjust') and l.delta > 0))
          and ${ledgerCounted(sql)} and ${oCond}
      ) or exists (
        select 1 from credit_hold h join organization o on o.id = h.workspace_id
        where h.status = 'captured' and h.updated_at < ${to}
          and h.overage_absorbed > 0 and h.user_id not in (select id from x_users) and ${oCond}
      ) or exists (
        select 1 from ai_message m join ai_conversation c on c.id = m.conversation_id
          join organization o on o.id = c.workspace_id
        where m.role = 'assistant' and m.status in ('completed', 'failed', 'aborted')
          and m.updated_at < ${to} and c.user_id not in (select id from x_users) and ${oCond}
      ) or exists (
        select 1 from ai_task t join organization o on o.id = t.workspace_id
        where t.status in ('succeeded', 'failed')
          and coalesce(t.finished_at, t.updated_at) < ${to}
          and t.user_id not in (select id from x_users) and ${oCond}
      ) or exists (
        select 1 from payment p join organization o on o.id = p.workspace_id
          left join purchase pu on pu.id = p.purchase_id
        where (p.paid_at < ${to} or (p.refunded_amount > 0 and p.updated_at < ${to}))
          and not ${paymentExcluded(sql)} and ${oCond}
      ) or exists (
        select 1 from payment_refund r join payment p on p.id = r.payment_id
          join organization o on o.id = p.workspace_id
          left join purchase pu on pu.id = p.purchase_id
        where r.created_at < ${to} and r.amount > 0
          and not ${paymentExcluded(sql)} and ${oCond}
      )) as "hasData",
      exists (select 1 from metrics_daily_site where site = ${UNASSIGNED_SITE} and day <= ${day}) as "hasDailyRows",
      exists (select 1 from metrics_cohort_weekly_site where site = ${UNASSIGNED_SITE} and cohort_week <= ${day}) as "hasCohortRows"`
  return {
    hasData: row?.hasData ?? false,
    hasDailyRows: row?.hasDailyRows ?? false,
    hasCohortRows: row?.hasCohortRows ?? false,
  }
}

async function runScopeRound(
  db: Database,
  day: string,
  appNow: Date,
  target?: SiteMetricsTarget,
  runRetention = true,
) {
  let failure: unknown
  let recomputed = 0
  let backfilled = 0
  try {
    recomputed = await recomputeRecentFlows(db, day, target)
    backfilled = await backfillDailyMetrics(db, day, appNow, target)
  } catch (error) {
    failure = error
  }
  await refreshCohortFunnel(db, day, target)
  if (runRetention) await refreshCohortRetention(db, day, target)
  return { recomputed, backfilled, failure }
}

/**
 * 一轮每日汇总：前一日 → 近 35 天重算可重算列 → 近 90 天里其余过期的天全部补算 → 刷新漏斗 → 重算留存；均为覆盖写，
 * 重跑结果相同。多站配置（`sites.length >= 2`）在同一轮中按站点分组聚合更新 `metrics_daily_site` /
 * `metrics_cohort_weekly_site`（有未归属计入事件或历史未归属行时另维护 `__unassigned__`）；
 * 单站（`sites.length === 0`）完全跳过分站表。
 * 前面某步失败时漏斗与留存照常算，最后再抛出第一个错误。
 */
export async function runMetricsDailyRound(
  db: Database,
  day: string,
  appNow = new Date(),
  options?: { readonly sites?: readonly string[] },
) {
  const deployment = await runScopeRound(db, day, appNow)
  let failure: unknown = deployment.failure
  const sites = options?.sites ?? configuredSiteIds(templateConfig)
  if (sites.length >= 2) {
    const targets: SiteMetricsTarget[] = sites.map((siteId) => ({
      siteKey: siteId,
      filter: { kind: 'site', siteId },
    }))
    const unassigned = await inspectUnassigned(db, day, sites)
    const includeUnassigned =
      unassigned.hasData || unassigned.hasDailyRows || unassigned.hasCohortRows
    if (includeUnassigned) {
      targets.push({
        siteKey: UNASSIGNED_SITE,
        filter: { kind: 'unassigned', knownSites: sites },
        existingOnly: !unassigned.hasData,
      })
    }
    try {
      await recomputeRecentFlowsMultiSite(db, day, sites, targets, includeUnassigned)
      await backfillDailyMetricsMultiSite(db, day, appNow, sites, targets, includeUnassigned)
    } catch (error) {
      if (!failure) failure = error
    }
    try {
      await refreshCohortFunnelMultiSite(db, day, sites, targets, includeUnassigned)
    } catch (error) {
      if (!failure) failure = error
    }
    try {
      const retentionTargets = targets.filter(
        (t) => t.siteKey !== UNASSIGNED_SITE || unassigned.hasData || unassigned.hasCohortRows,
      )
      await refreshCohortRetentionMultiSite(db, day, sites, retentionTargets, includeUnassigned)
    } catch (error) {
      if (!failure) failure = error
    }
  }
  if (failure) throw failure
  return { recomputed: deployment.recomputed, backfilled: deployment.backfilled }
}

export async function runMetricsDaily(context: { db: DatabaseAccess }, scheduledTime: number) {
  const day = new Date(scheduledTime - DAY_MS).toISOString().slice(0, 10)
  const { recomputed, backfilled } = await runMetricsDailyRound(context.db.business(), day)
  log.info('cron.metrics-daily', { day, recomputed, backfilled })
}

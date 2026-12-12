import { type TemplateConfig, UNASSIGNED_SITE } from '@saas/config'
import {
  countPayingUsers,
  countPayingUsersByBucket,
  countPayingUsersByBucketGrouped,
  countPayingUsersGrouped,
  type Database,
  funnelCheckText,
  METRICS_VERSION,
  type MetricsCohortWeekly,
  type MetricsDaily,
  type MetricsSql,
  metricsCohortWeekly,
  metricsCohortWeeklySite,
  metricsDaily,
  metricsDailySite,
  organization,
  populationDigests,
  populationDigestsBySite,
  refundRequest,
  type SiteMetricScope,
} from '@saas/db'
import { log } from '@saas/shared/log'
import {
  and,
  count,
  eq,
  gt,
  gte,
  inArray,
  isNull,
  lte,
  min,
  notInArray,
  or,
  sql,
} from 'drizzle-orm'
import { z } from 'zod'
import { m } from '../../paraglide-admin/messages.js'
import { templateConfig } from '../../server/template-config.ts'
import type { AdminPendingDecl, WebPluginRegistration } from '../plugins/contract.ts'
import {
  adminSiteSchema,
  assertAdminSite,
  type ConfiguredSiteInfo,
  listConfiguredSites,
  optionalAdminSite,
} from './sites.ts'

/**
 * 后台概况的数据（admin-charts-console 决策 3）：后台概况页、MCP `metrics.dashboard` 与总控台共用，
 * 口径只写在这里与每日汇总（apps/jobs/src/cron/metrics-daily.ts）。只读汇总表，
 * 付款人数按区间现算去重；不含任何邮箱或用户编号。只在服务端运行（读库、用后台文案生成待处理项名称），
 * 公开的 MCP 入口经它取数，命名为 .server.ts，后台文案不会进公开页脚本（scripts/check-admin-copy.mjs）。
 */

export const DASHBOARD_RANGES = [7, 30, 90] as const
export type DashboardRange = (typeof DASHBOARD_RANGES)[number]
export const dashboardInputSchema = z.object({
  range: z.union([z.literal(7), z.literal(30), z.literal(90)]).default(30),
  site: adminSiteSchema.optional(),
})

export const dashboardBySiteInputSchema = z.strictObject({
  range: z.union([z.literal(7), z.literal(30), z.literal(90)]).default(30),
})

/** 币种 → 最小单位金额 */
export type Money = Record<string, number>

/** 一个关键数字：本期、上一段等长时间、较上期变化（上期为 0 或没有值时为 null）与按桶走势 */
export interface Kpi<T> {
  value: T
  previous: T
  delta: number | null
  spark: number[]
}

/** 付费转化：没在同一名单、同一次漏斗刷新里核实的部分都为 null，走势的每一段也一样 */
export interface ConversionKpi {
  value: number | null
  previous: number | null
  delta: number | null
  spark: (number | null)[]
}

/** 按币种的关键数字：每个币种各自的本期、上期、涨跌与按桶的净额走势 */
export interface MoneyKpi {
  value: Money
  previous: Money
  delta: Record<string, number | null>
  spark: Record<string, number[]>
}

export interface DashboardBucket {
  /** 桶的首尾 UTC 日（含），90 天时为自然周在区间内的部分 */
  start: string
  end: string
  /**
   * 桶覆盖的天数：按天为 1，按周为 1–7；首个有汇总数据的周从 firstMetricDay 算起（之前还没有数据，不算覆盖）
   */
  days: number
  /**
   * 按周时不满 7 天（区间首尾截断的周、首个有数据的周从周中开始）为 true，图表画浅一档并在提示里说明；按天恒为 false
   */
  partial: boolean
  registrations: number
  revenueOneTime: Money
  revenueSubscription: Money
  /** 一次性与订阅退款合计 */
  refunds: Money
  /** 按原付款类型拆开的退款，收入图据此先从对应的段扣 */
  refundsOneTime: Money
  refundsSubscription: Money
  creditsConsumed: number
  creditsGranted: number
  generationsSucceeded: number
  generationsFailed: number
}

// type 而非 interface：MCP 的 toolResult 要求可赋给 Record<string, unknown>
export type AdminDashboard = {
  /** 仅按站查询时回显实际站点 ID（防止旧上游静默忽略 site 参数把全量当分站展示） */
  site?: string
  /** 仅按站查询时返回：同区间是否存在非零的未归属历史行（__unassigned__） */
  unassignedHistory?: boolean
  range: DashboardRange
  bucket: 'day' | 'week'
  /** 区间首尾 UTC 日（含） */
  from: string
  to: string
  /** 最新汇总日结束时刻；还没有汇总时为 null */
  dataThrough: string | null
  /** 有汇总数据的第一天，总控台据此算「上线第 N 天」 */
  firstMetricDay: string | null
  kpis: {
    registrations: Kpi<number>
    /** 已扣退款，按币种分别给出净额、涨跌与走势（含只发生退款的币种），不做汇率换算 */
    revenue: MoneyKpi
    payingUsers: Kpi<number>
    /** 区间内注册的人中至今付过款的比例，与漏斗第三步一致 */
    paidConversion: ConversionKpi
    creditsConsumed: Kpi<number>
  }
  series: DashboardBucket[]
  /**
   * 区间内注册的人、其中至今成功生成过的人、至今付过款的人。漏斗没有在整段区间按当前名单、同一次刷新核实时，
   * 后两步为 null（与付费转化同一口径），不显示成 0
   */
  funnel: { registered: number; activated: number | null; paid: number | null }
  /**
   * 最近 4 个已过完第 1 周的注册周（旧到新），最早一行的第 4 周也已过完；size 为同期群人数，
   * weeks 为第 1–4 周仍活跃的比例，未过完或无人为 null
   */
  retention: { cohortWeek: string; size: number; weeks: (number | null)[] }[]
  /** 最新汇总日的每月订阅收入快照 */
  mrr: Money
  overage: { total: number; byModel: Record<string, number> }
}

const DAY_MS = 86_400_000
const addDays = (day: string, days: number) =>
  new Date(Date.parse(`${day}T00:00:00.000Z`) + days * DAY_MS).toISOString().slice(0, 10)
const dayStart = (day: string) => new Date(`${day}T00:00:00.000Z`)
/** ISO 周的周一 */
const weekStart = (day: string) => addDays(day, -((dayStart(day).getUTCDay() + 6) % 7))
const daysBetween = (from: string, to: string) =>
  Array.from({ length: (Date.parse(to) - Date.parse(from)) / DAY_MS + 1 }, (_, index) =>
    addDays(from, index),
  )

/**
 * 区间内的天按桶分组：按天每天一组；按周按自然周（周一至周日）合并，首尾不满 7 天的周只取区间内的天
 */
export function groupDays(from: string, end: string, bucket: 'day' | 'week'): string[][] {
  const groups: string[][] = []
  for (const day of daysBetween(from, end)) {
    const last = groups.at(-1)
    if (bucket === 'week' && last?.[0] && weekStart(last[0]) === weekStart(day)) last.push(day)
    else groups.push([day])
  }
  return groups
}

/**
 * 一个桶覆盖的天数与是否不满一周：首个有数据的日子（firstMetricDay）落在桶中间时，只算它及之后的天；
 * 桶的起止（start、end）不变
 */
export function bucketCoverage(
  days: readonly string[],
  firstMetricDay: string | null,
  bucket: 'day' | 'week',
): { days: number; partial: boolean } {
  const covered =
    firstMetricDay && (days[0] ?? '') < firstMetricDay && firstMetricDay <= (days.at(-1) ?? '')
      ? days.filter((day) => day >= firstMetricDay).length
      : days.length
  return { days: covered, partial: bucket === 'week' && covered < 7 }
}

function addMoney(target: Money, source: Money, sign = 1) {
  for (const [currency, amount] of Object.entries(source))
    target[currency] = (target[currency] ?? 0) + sign * amount
  return target
}
const sum = (rows: MetricsDaily[], pick: (row: MetricsDaily) => number) =>
  rows.reduce((total, row) => total + pick(row), 0)
const netRevenue = (rows: MetricsDaily[]) => {
  const total: Money = {}
  for (const row of rows) {
    addMoney(total, row.revenueOneTime)
    addMoney(total, row.revenueSubscription)
    addMoney(total, row.refundsOneTime, -1)
    addMoney(total, row.refundsSubscription, -1)
  }
  return total
}
const ratio = (numerator: number, denominator: number) =>
  denominator > 0 ? numerator / denominator : null
/** 较上期变化；上期为 0 或缺值时不算百分比 */
export const kpiDelta = (value: number | null, previous: number | null) =>
  value === null || previous === null || previous === 0 ? null : (value - previous) / previous

/** comparable 为 false 时（两段之一缺汇总行，或有没按当前名单算过的行）不算涨跌 */
function kpi(value: number, previous: number, spark: number[], comparable = true): Kpi<number> {
  return { value, previous, delta: comparable ? kpiDelta(value, previous) : null, spark }
}

type DashboardReader = Pick<Database, 'select'>
type AnchorInfo = {
  end: string
  latest: string | null
  first: string | null
  firstUser: string | null
}
type ReadDailyRow = { row: MetricsDaily; check: string }
type PrefetchedDashboardData = {
  readonly anchor: AnchorInfo
  readonly read: ReadDailyRow[]
  readonly payingNow: number
  readonly payingBefore: number
  readonly payingBuckets: Map<string, number>
  readonly digests: Map<string, string>
  readonly retentionCells: Pick<
    MetricsCohortWeekly,
    'cohortWeek' | 'weekOffset' | 'cohortSize' | 'retained'
  >[]
}

/** 区间锚定最新的已汇总日（不晚于昨天），避免汇总尚未跑完时最后一根柱子空着 */
async function anchor(db: DashboardReader, now: Date, site?: string): Promise<AnchorInfo> {
  const yesterday = addDays(now.toISOString().slice(0, 10), -1)
  if (site) {
    const [row] = await db
      .select({
        latest: sql<
          string | null
        >`max(${metricsDailySite.day}) filter (where ${metricsDailySite.day} <= ${yesterday})`,
        first: min(metricsDailySite.day),
        firstUser: sql<string | null>`least(
          (select to_char(min(created_at at time zone 'UTC'), 'YYYY-MM-DD') from "user" where site = ${site}),
          (select to_char(min(created_at at time zone 'UTC'), 'YYYY-MM-DD') from organization where site = ${site})
        )`,
      })
      .from(metricsDailySite)
      .where(eq(metricsDailySite.site, site))
    return {
      end: row?.latest ?? yesterday,
      latest: row?.latest ?? null,
      first: row?.first ?? null,
      firstUser: row?.firstUser ?? null,
    }
  }
  const [row] = await db
    .select({
      latest: sql<
        string | null
      >`max(${metricsDaily.day}) filter (where ${metricsDaily.day} <= ${yesterday})`,
      first: min(metricsDaily.day),
      // 首个用户注册的 UTC 日：比较与漏斗核验从这天起每天都要有行，不用首条汇总日代替
      firstUser: sql<
        string | null
      >`(select to_char(min(created_at at time zone 'UTC'), 'YYYY-MM-DD') from "user")`,
    })
    .from(metricsDaily)
  return {
    end: row?.latest ?? yesterday,
    latest: row?.latest ?? null,
    first: row?.first ?? null,
    firstUser: row?.firstUser ?? null,
  }
}

/** 批量读取全部已配置站点的锚定信息（单次分组查询，避免按站循环） */
async function anchorsForSites(
  db: DashboardReader,
  client: MetricsSql,
  now: Date,
  siteIds: readonly string[],
): Promise<Map<string, AnchorInfo>> {
  const yesterday = addDays(now.toISOString().slice(0, 10), -1)
  const out = new Map<string, AnchorInfo>(
    siteIds.map((id) => [id, { end: yesterday, latest: null, first: null, firstUser: null }]),
  )
  if (siteIds.length === 0) return out
  const [dailyRows, userFirstRows, orgFirstRows] = await Promise.all([
    db
      .select({
        site: metricsDailySite.site,
        latest: sql<
          string | null
        >`max(${metricsDailySite.day}) filter (where ${metricsDailySite.day} <= ${yesterday})`,
        first: min(metricsDailySite.day),
      })
      .from(metricsDailySite)
      .where(inArray(metricsDailySite.site, [...siteIds]))
      .groupBy(metricsDailySite.site),
    client<{ site: string; firstDay: string }[]>`
      select site, to_char(min(created_at at time zone 'UTC'), 'YYYY-MM-DD') as "firstDay"
      from "user" where site in ${client([...siteIds])} group by site`,
    client<{ site: string; firstDay: string }[]>`
      select site, to_char(min(created_at at time zone 'UTC'), 'YYYY-MM-DD') as "firstDay"
      from organization where site in ${client([...siteIds])} group by site`,
  ])
  for (const row of dailyRows) {
    const info = out.get(row.site)
    if (!info) continue
    info.latest = row.latest ?? null
    info.first = row.first ?? null
    info.end = row.latest ?? yesterday
  }
  for (const row of [...userFirstRows, ...orgFirstRows]) {
    const info = out.get(row.site)
    if (!info || !row.firstDay) continue
    if (!info.firstUser || row.firstDay < info.firstUser) info.firstUser = row.firstDay
  }
  return out
}

/**
 * 检查区间内是否存在任何非零未归属历史数据：覆盖流量、存量（totalUsers/totalWorkspaces/paidWorkspaces/MRR）
 * 以及同区间的未归属周留存同期群（metrics_cohort_weekly_site.cohort_size > 0）。
 */
async function hasUnassignedHistory(
  db: DashboardReader,
  from: string,
  to: string,
  retentionWeeks: readonly string[],
): Promise<boolean> {
  const [dailyRow] = await db
    .select({ found: sql<boolean>`true` })
    .from(metricsDailySite)
    .where(
      and(
        eq(metricsDailySite.site, UNASSIGNED_SITE),
        gte(metricsDailySite.day, from),
        lte(metricsDailySite.day, to),
        sql`(
          ${metricsDailySite.registrations} > 0
          or ${metricsDailySite.totalUsers} > 0
          or ${metricsDailySite.totalWorkspaces} > 0
          or ${metricsDailySite.creditsConsumed} > 0
          or ${metricsDailySite.creditsGranted} > 0
          or ${metricsDailySite.overageAbsorbed} > 0
          or ${metricsDailySite.textCompleted} > 0
          or ${metricsDailySite.textFailed} > 0
          or ${metricsDailySite.textAborted} > 0
          or coalesce(${metricsDailySite.mediaSucceeded}, 0) > 0
          or coalesce(${metricsDailySite.mediaFailed}, 0) > 0
          or ${metricsDailySite.revenueOneTime} <> '{}'::jsonb
          or ${metricsDailySite.revenueSubscription} <> '{}'::jsonb
          or ${metricsDailySite.refundsOneTime} <> '{}'::jsonb
          or ${metricsDailySite.refundsSubscription} <> '{}'::jsonb
          or ${metricsDailySite.payingUsers} > 0
          or ${metricsDailySite.paidWorkspaces} > 0
          or ${metricsDailySite.mrrByCurrency} <> '{}'::jsonb
        )`,
      ),
    )
    .limit(1)
  if (dailyRow?.found) return true
  if (retentionWeeks.length === 0) return false
  const [cohortRow] = await db
    .select({ found: sql<boolean>`true` })
    .from(metricsCohortWeeklySite)
    .where(
      and(
        eq(metricsCohortWeeklySite.site, UNASSIGNED_SITE),
        inArray(metricsCohortWeeklySite.cohortWeek, [...retentionWeeks]),
        gt(metricsCohortWeeklySite.cohortSize, 0),
      ),
    )
    .limit(1)
  return Boolean(cohortRow?.found)
}

async function readAdminDashboardInternal(
  db: DashboardReader,
  client: MetricsSql,
  options: {
    readonly range: DashboardRange
    readonly site?: string | undefined
    readonly anchorEnd?: string | undefined
    readonly expectedFunnelThrough?: number | undefined
    readonly unassignedHistoryOverride?: boolean | undefined
    readonly prefetched?: PrefetchedDashboardData | undefined
  },
  now: Date,
): Promise<AdminDashboard> {
  const { range, site, prefetched } = options
  const siteFilter: SiteMetricScope | undefined = site ? { kind: 'site', siteId: site } : undefined
  const anchored = prefetched?.anchor ?? (await anchor(db, now, site))
  const end = options.anchorEnd ?? anchored.end
  const { latest, first, firstUser } = anchored
  const from = addDays(end, 1 - range)
  const previousFrom = addDays(from, -range)
  const latestRetentionWeek = latestCohortWeek(end)
  const retentionWeeks = [21, 14, 7, 0].map((days) => addDays(latestRetentionWeek, -days))
  const retentionFrom = retentionWeeks[0] ?? addDays(latestRetentionWeek, -21)
  const fetchFrom = previousFrom < retentionFrom ? previousFrom : retentionFrom
  // 行与漏斗校验值同一条语句读出，中间不会夹进别的写入
  const read: ReadDailyRow[] = prefetched
    ? prefetched.read
    : site
      ? await db
          .select({
            row: metricsDailySite,
            check: sql<string>`${sql.raw(funnelCheckText('metrics_daily_site'))}`,
          })
          .from(metricsDailySite)
          .where(
            and(
              eq(metricsDailySite.site, site),
              gte(metricsDailySite.day, fetchFrom),
              lte(metricsDailySite.day, end),
            ),
          )
      : await db
          .select({
            row: metricsDaily,
            check: sql<string>`${sql.raw(funnelCheckText('metrics_daily'))}`,
          })
          .from(metricsDaily)
          .where(and(gte(metricsDaily.day, fetchFrom), lte(metricsDaily.day, end)))
  const rows = read.map((entry) => entry.row)
  const byDay = new Map(rows.map((row) => [row.day, row]))
  // 批量接口传入统一截止日 anchorEnd 时，仅认可该日存在有效汇总行，避免混用更早或不同的截止日
  const effectiveLatest =
    options.anchorEnd !== undefined
      ? byDay.has(end)
        ? end
        : null
      : latest && latest <= end
        ? latest
        : byDay.has(end)
          ? end
          : null
  const pickRows = (start: string, finish: string) =>
    rows.filter((row) => row.day >= start && row.day <= finish)
  const current = pickRows(from, end)
  const previous = pickRows(previousFrom, addDays(from, -1))

  const bucket = range === 90 ? 'week' : 'day'
  const groups = groupDays(from, end, bucket)
  const bucketRows = groups.map((days) =>
    days.map((day) => byDay.get(day)).filter((row): row is MetricsDaily => Boolean(row)),
  )
  const series: DashboardBucket[] = groups.map((days, index) => {
    const group = bucketRows[index] ?? []
    const refunds: Money = {}
    const refundsOneTime: Money = {}
    const refundsSubscription: Money = {}
    for (const row of group) {
      addMoney(refundsOneTime, row.refundsOneTime)
      addMoney(refundsSubscription, row.refundsSubscription)
    }
    addMoney(addMoney(refunds, refundsOneTime), refundsSubscription)
    return {
      start: days[0] ?? from,
      end: days.at(-1) ?? end,
      ...bucketCoverage(days, first, bucket),
      registrations: sum(group, (row) => row.registrations),
      revenueOneTime: group.reduce((total, row) => addMoney(total, row.revenueOneTime), {}),
      revenueSubscription: group.reduce(
        (total, row) => addMoney(total, row.revenueSubscription),
        {},
      ),
      refunds,
      refundsOneTime,
      refundsSubscription,
      creditsConsumed: sum(group, (row) => row.creditsConsumed),
      creditsGranted: sum(group, (row) => row.creditsGranted),
      generationsSucceeded: sum(group, (row) => row.textCompleted + (row.mediaSucceeded ?? 0)),
      generationsFailed: sum(group, (row) => row.textFailed + (row.mediaFailed ?? 0)),
    }
  })

  // 付款人数不能逐日相加：区间与每个桶分别现算去重
  const endExclusive = dayStart(addDays(end, 1))
  const [payingNow, payingBefore, payingBuckets] = prefetched
    ? [prefetched.payingNow, prefetched.payingBefore, prefetched.payingBuckets]
    : await Promise.all([
        countPayingUsers(client, dayStart(from), endExclusive, siteFilter),
        countPayingUsers(client, dayStart(previousFrom), dayStart(from), siteFilter),
        countPayingUsersByBucket(client, dayStart(from), endExclusive, bucket, siteFilter),
      ])

  // 较上期只在两段都完整且口径相同时给：首个用户注册以来的每一天都有行（之前的天按 0 算；还没有用户时
  // 全部按 0 算），且都是当前指标版本、按现在的不计入名单算的。名单刚变还没重算，或行早于近 90 天不再重算时不比。
  // 首条汇总日只用于显示实际覆盖范围，不当成上线日：首条之前缺的汇总不能当成 0
  const digests =
    prefetched?.digests ?? (await populationDigests(client, previousFrom, end, siteFilter))
  const upToDate = (day: string) => {
    const row = byDay.get(day)
    return row && row.metricsVersion >= METRICS_VERSION && row.populationDigest === digests.get(day)
      ? row
      : undefined
  }
  // 只有首个用户注册以前、又没有行的天按 0 算；有行的天照行上的状态判断
  const beforeLaunch = (day: string) => (firstUser === null || day < firstUser) && !byDay.has(day)
  const covered = (start: string, finish: string) =>
    daysBetween(start, finish).every((day) => beforeLaunch(day) || upToDate(day))
  const comparable = covered(from, end) && covered(previousFrom, addDays(from, -1))

  // 收入按币种分别算净额、涨跌与走势，不做汇率换算；只发生退款的币种也列出
  const revenueNow = netRevenue(current)
  const revenueBefore = netRevenue(previous)
  const currencies = [
    ...new Set([...Object.keys(revenueNow), ...Object.keys(revenueBefore)]),
  ].sort()
  const bucketRevenue = bucketRows.map(netRevenue)

  const registered = sum(current, (row) => row.registrations)
  const paid = sum(current, (row) => row.cohortPaid)
  // 付费转化与漏斗只在整段可信时给值：首个用户注册以来的每一天都按现在的名单算过，漏斗核实标记与
  // 行上的数字、名单都对得上（分子分母出自同一名单，之后没被别的写入改过），且是同一次刷新
  // （截止时间相同）。缺天、没刷新过、名单变了还没重算、两段截止时间不同，都返回 null。
  const checks = new Map(read.map(({ row, check }) => [row.day, check]))
  const funnelMark = (start: string, finish: string) => {
    const marks = new Set<number>()
    for (const day of daysBetween(start, finish)) {
      if (beforeLaunch(day)) continue
      const row = upToDate(day)
      if (!row?.funnelThrough || row.funnelDigest !== `${digests.get(day)}:${checks.get(day)}`)
        return null
      if (
        options.expectedFunnelThrough !== undefined &&
        row.funnelThrough.getTime() !== options.expectedFunnelThrough
      )
        return null
      marks.add(row.funnelThrough.getTime())
    }
    return marks.size > 1 ? null : { through: [...marks][0] }
  }
  const markNow = funnelMark(from, end)
  const markBefore = funnelMark(previousFrom, addDays(from, -1))
  const conversionNow = markNow ? ratio(paid, registered) : null
  const conversionBefore =
    markNow &&
    markBefore &&
    (markNow.through === undefined ||
      markBefore.through === undefined ||
      markNow.through === markBefore.through)
      ? ratio(
          sum(previous, (row) => row.cohortPaid),
          sum(previous, (row) => row.registrations),
        )
      : null

  const overageByModel: Record<string, number> = {}
  for (const row of current)
    for (const [model, value] of Object.entries(row.overageByModel))
      overageByModel[model] = (overageByModel[model] ?? 0) + value

  const unassignedHistory =
    site !== undefined
      ? (options.unassignedHistoryOverride ??
        (await hasUnassignedHistory(db, from, end, retentionWeeks)))
      : undefined

  return {
    ...(site !== undefined && { site, unassignedHistory: unassignedHistory ?? false }),
    range,
    bucket,
    from,
    to: end,
    dataThrough: effectiveLatest
      ? (byDay.get(effectiveLatest)?.dataThrough.toISOString() ?? null)
      : null,
    firstMetricDay: first,
    kpis: {
      registrations: kpi(
        registered,
        sum(previous, (row) => row.registrations),
        series.map((entry) => entry.registrations),
        comparable,
      ),
      revenue: {
        value: revenueNow,
        previous: revenueBefore,
        delta: Object.fromEntries(
          currencies.map((currency) => [
            currency,
            comparable ? kpiDelta(revenueNow[currency] ?? 0, revenueBefore[currency] ?? 0) : null,
          ]),
        ),
        spark: Object.fromEntries(
          currencies.map((currency) => [
            currency,
            bucketRevenue.map((money) => money[currency] ?? 0),
          ]),
        ),
      },
      // 付款人数从付款记录去重现算，涨跌与其他数字同一完整性条件
      payingUsers: kpi(
        payingNow,
        payingBefore,
        groups.map(
          (days) =>
            payingBuckets.get(bucket === 'week' ? weekStart(days[0] ?? from) : (days[0] ?? from)) ??
            0,
        ),
        comparable,
      ),
      paidConversion: {
        value: conversionNow,
        previous: conversionBefore,
        delta: comparable ? kpiDelta(conversionNow, conversionBefore) : null,
        // 比率先合并分子分母再除；没核实的那段为 null，核实过但没人注册的为 0
        spark: groups.map((days, index) => {
          const group = bucketRows[index] ?? []
          if (!funnelMark(days[0] ?? from, days.at(-1) ?? end)) return null
          return (
            ratio(
              sum(group, (row) => row.cohortPaid),
              sum(group, (row) => row.registrations),
            ) ?? 0
          )
        }),
      },
      creditsConsumed: kpi(
        sum(current, (row) => row.creditsConsumed),
        sum(previous, (row) => row.creditsConsumed),
        series.map((entry) => entry.creditsConsumed),
        comparable,
      ),
    },
    series,
    funnel: {
      registered,
      activated: markNow ? sum(current, (row) => row.cohortActivated) : null,
      paid: markNow ? paid : null,
    },
    retention: await readRetention(db, end, rows, site, prefetched?.retentionCells),
    mrr: (effectiveLatest && byDay.get(effectiveLatest)?.mrrByCurrency) || {},
    overage: { total: sum(current, (row) => row.overageAbsorbed), byModel: overageByModel },
  }
}

export async function readAdminDashboard(
  db: Database,
  input: z.input<typeof dashboardInputSchema>,
  now = new Date(),
  config: Pick<TemplateConfig, 'sites'> = templateConfig,
): Promise<AdminDashboard> {
  const { range, site: rawSite } = dashboardInputSchema.parse(input)
  const site = optionalAdminSite(rawSite, config)
  return readAdminDashboardInternal(db, db.$client, { range, site }, now)
}

/** 第 1 周（注册周的下一周）在 end 当天结束前已过完的最近注册周 */
const latestCohortWeek = (end: string) => weekStart(addDays(end, -13))

/**
 * 最近 4 个已过完第 1 周的注册周的留存，最早一行第 1–4 周都已过完。人数与比例都取自留存表的
 * 同期群人数；还没有留存行时人数退回逐日注册数。
 */
async function readRetention(
  db: DashboardReader,
  end: string,
  rows: MetricsDaily[],
  site?: string,
  prefetchedCells?: Pick<
    MetricsCohortWeekly,
    'cohortWeek' | 'weekOffset' | 'cohortSize' | 'retained'
  >[],
) {
  const latest = latestCohortWeek(end)
  const weeks = [21, 14, 7, 0].map((days) => addDays(latest, -days))
  const cells =
    prefetchedCells ??
    (site
      ? await db
          .select()
          .from(metricsCohortWeeklySite)
          .where(
            and(
              eq(metricsCohortWeeklySite.site, site),
              inArray(metricsCohortWeeklySite.cohortWeek, weeks),
            ),
          )
      : await db
          .select()
          .from(metricsCohortWeekly)
          .where(inArray(metricsCohortWeekly.cohortWeek, weeks)))
  return weeks.map((cohortWeek) => {
    const sized = cells.find((entry) => entry.cohortWeek === cohortWeek)
    const size =
      sized?.cohortSize ??
      sum(
        rows.filter((row) => row.day >= cohortWeek && row.day <= addDays(cohortWeek, 6)),
        (row) => row.registrations,
      )
    return {
      cohortWeek,
      size,
      weeks: [1, 2, 3, 4].map((offset) => {
        const cell = cells.find(
          (entry) => entry.cohortWeek === cohortWeek && entry.weekOffset === offset,
        )
        return cell ? ratio(cell.retained, cell.cohortSize) : null
      }),
    }
  })
}

export interface AdminPendingItem {
  id: string
  label: string
  to: string
  search?: Record<string, unknown>
  /** 读取失败时为 null，其余项照常 */
  count: number | null
}

/** 核心的待处理项：退款待审（启用计费时，按空间归属站点过滤） */
const corePending: readonly AdminPendingDecl[] = [
  {
    id: 'refunds',
    label: 'admin_pending_refunds',
    order: 10,
    to: '/admin/billing/refunds',
    search: { offset: 0, status: 'pending' },
    scope: 'site',
    visible: () => templateConfig.billing.enabled,
    count: async (db, site) => {
      if (site) {
        const [row] = await db
          .select({ n: count() })
          // biome-ignore lint/plugin: 平台管理员的概况汇总跨空间待审退款数（按空间所属站点筛选）。
          .from(refundRequest)
          .innerJoin(organization, eq(organization.id, refundRequest.workspaceId))
          .where(and(eq(refundRequest.status, 'pending'), eq(organization.site, site)))
        return row?.n ?? 0
      }
      const [row] = await db
        .select({ n: count() })
        // biome-ignore lint/plugin: 平台管理员的概况汇总跨空间待审退款数。
        .from(refundRequest)
        .where(eq(refundRequest.status, 'pending'))
      return row?.n ?? 0
    },
    countUnassigned: async (db, knownSites) => {
      const [row] = await db
        .select({ n: count() })
        // biome-ignore lint/plugin: 平台管理员的概况汇总未归属空间的待审退款数。
        .from(refundRequest)
        .innerJoin(organization, eq(organization.id, refundRequest.workspaceId))
        .where(
          and(
            eq(refundRequest.status, 'pending'),
            knownSites.length > 0
              ? or(isNull(organization.site), notInArray(organization.site, [...knownSites]))
              : isNull(organization.site),
          ),
        )
      return row?.n ?? 0
    },
  },
]

type SiteAdminPendingDecl = Extract<AdminPendingDecl, { scope: 'site' }>
const isSitePendingDecl = (decl: AdminPendingDecl): decl is SiteAdminPendingDecl =>
  decl.scope === 'site'

async function resolveVisiblePendingDecls(plugins?: readonly WebPluginRegistration[]) {
  // 插件注册表按需加载，读取概况数据的调用方（MCP 等）不必带上全部插件入口
  const registered = plugins ?? (await import('../../plugins.gen.ts')).default
  return [...corePending, ...registered.flatMap(({ entry }) => entry.adminPending ?? [])]
    .filter((decl) => decl.visible?.() ?? true)
    .sort((a, b) => a.order - b.order)
}

function toPendingItem(decl: AdminPendingDecl, value: number | null): AdminPendingItem {
  return {
    id: decl.id,
    // 插件按文案键登记，这里在服务端按当前后台语言取字
    label: (m[decl.label] as () => string)(),
    to: decl.to,
    ...(decl.search && { search: decl.search }),
    count: value,
  }
}

async function evaluatePendingDecls<D extends AdminPendingDecl>(
  decls: readonly D[],
  run: (decl: D) => Promise<number>,
): Promise<AdminPendingItem[]> {
  return Promise.all(
    decls.map(async (decl) => {
      let value: number | null = null
      try {
        value = await run(decl)
      } catch (error) {
        log.warn('admin.pending_count_failed', { id: decl.id, error })
      }
      return toPendingItem(decl, value)
    }),
  )
}

function asSavepointDatabase(sp: Parameters<Parameters<Database['transaction']>[0]>[0]): Database {
  const spClient = (sp as unknown as { session?: { client?: Database['$client'] } }).session?.client
  if (typeof spClient !== 'function') {
    throw new Error('Drizzle savepoint session client is unavailable')
  }
  // 保留保存点事务自身的 Drizzle 能力（含嵌套保存点）并在同连接上补齐 `$client`，兼容使用原始 SQL 查询的旧插件
  return Object.assign(sp, { $client: spClient }) as unknown as Database
}

/** 在只读事务内按保存点顺序执行待处理查询：共享同一可重复读快照，单项失败回滚保存点而不中断整笔事务 */
async function evaluatePendingInTx<D extends AdminPendingDecl>(
  tx: Parameters<Parameters<Database['transaction']>[0]>[0],
  decls: readonly D[],
  run: (sp: Database, decl: D) => Promise<number>,
): Promise<AdminPendingItem[]> {
  const items: AdminPendingItem[] = []
  for (const decl of decls) {
    let value: number | null = null
    try {
      value = await tx.transaction((sp) => run(asSavepointDatabase(sp), decl))
    } catch (error) {
      log.warn('admin.pending_count_failed', { id: decl.id, error })
    }
    items.push(toPendingItem(decl, value))
  }
  return items
}

/**
 * 概况「待处理」：核心退款待审与启用插件声明的各项（决策 6），打开时现取；
 * 每项独立读取，某项失败时只该项为 null。传 `options.site` 时只返回显式声明 `scope === 'site'` 的项。
 */
export async function readAdminPending(
  db: Database,
  plugins?: readonly WebPluginRegistration[],
  options?: {
    readonly site?: string | undefined
    readonly config?: Pick<TemplateConfig, 'sites'> | undefined
  },
): Promise<AdminPendingItem[]> {
  const decls = await resolveVisiblePendingDecls(plugins)
  if (options?.site !== undefined) {
    const site = assertAdminSite(options.site, options.config ?? templateConfig)
    return evaluatePendingDecls(decls.filter(isSitePendingDecl), (decl) => decl.count(db, site))
  }
  return evaluatePendingDecls(decls, (decl) => decl.count(db))
}

export type AdminPendingScoped = {
  site: string
  items: AdminPendingItem[]
  deploymentItems: AdminPendingItem[]
}

/** 按站点拆分的待处理：`items` 为该站 `scope === 'site'` 项，`deploymentItems` 为部署共用项（含缺省未声明 scope 的旧插件） */
export async function readAdminPendingScoped(
  db: Database,
  options: {
    readonly site: string
    readonly plugins?: readonly WebPluginRegistration[]
    readonly config?: Pick<TemplateConfig, 'sites'> | undefined
  },
): Promise<AdminPendingScoped> {
  const site = assertAdminSite(options.site, options.config ?? templateConfig)
  const decls = await resolveVisiblePendingDecls(options.plugins)
  const siteDecls = decls.filter(isSitePendingDecl)
  const deploymentDecls = decls.filter((decl) => !isSitePendingDecl(decl))
  const [items, deploymentItems] = await Promise.all([
    evaluatePendingDecls(siteDecls, (decl) => decl.count(db, site)),
    evaluatePendingDecls(deploymentDecls, (decl) => decl.count(db)),
  ])
  return { site, items, deploymentItems }
}

/** 无共同汇总日时返回的未就绪概况：不凭缺行生成 0 值序列，明确返回 `dataThrough: null` 与缺值漏斗 */
function unreadyDashboard(
  range: DashboardRange,
  end: string,
  anchorInfo: AnchorInfo,
  site?: string,
  unassignedHistory?: boolean,
): AdminDashboard {
  const from = addDays(end, 1 - range)
  const bucket = range === 90 ? 'week' : 'day'
  return {
    ...(site !== undefined && { site, unassignedHistory: unassignedHistory ?? false }),
    range,
    bucket,
    from,
    to: end,
    dataThrough: null,
    firstMetricDay: anchorInfo.first,
    kpis: {
      registrations: { value: 0, previous: 0, delta: null, spark: [] },
      revenue: { value: {}, previous: {}, delta: {}, spark: {} },
      payingUsers: { value: 0, previous: 0, delta: null, spark: [] },
      paidConversion: { value: null, previous: null, delta: null, spark: [] },
      creditsConsumed: { value: 0, previous: 0, delta: null, spark: [] },
    },
    series: [],
    funnel: { registered: 0, activated: null, paid: null },
    retention: [],
    mrr: {},
    overage: { total: 0, byModel: {} },
  }
}

export type AdminDashboardBySite = {
  siteScopeVersion: 1
  multiSite: boolean
  sites: (ConfiguredSiteInfo & {
    dashboard: AdminDashboard
    pending: AdminPendingItem[]
  })[]
  deploymentDashboard: AdminDashboard
  deploymentPending: AdminPendingItem[]
  /** 多站模式下按站待处理项中属于未归属（site 为空或不在已配置站点）的数量，确保各站 + 未归属 = 全量；单站为空数组 */
  unassignedPending: AdminPendingItem[]
  unassignedHistory: boolean
  /** 尚无汇总行或最新汇总日落后于部署最新日的已配置站点 ID 列表 */
  laggingSites: string[]
  /** 是否存在空站或滞后站（为 true 时其余有数据范围已对齐到共同最新截止日） */
  partialCoverage: boolean
}

/**
 * 同快照读取全部已配置站点概况 + 部署合计概况 + 按站点/部署/未归属拆分的待处理项。
 * 所有概况读与待处理读（经保存点隔离单项错误）均在单个 `repeatable read read only` 事务中完成，
 * 多站模式下批量拉取分站日表/留存/摘要/付款人数，并将有数据的站点与部署统一锚定到共同最新截止日，
 * 避免同一次响应混用不同截止日期。
 */
export async function readAdminDashboardBySite(
  db: Database,
  input: z.input<typeof dashboardBySiteInputSchema>,
  now = new Date(),
  config: Pick<TemplateConfig, 'sites'> = templateConfig,
  plugins?: readonly WebPluginRegistration[],
): Promise<AdminDashboardBySite> {
  const { range } = dashboardBySiteInputSchema.parse(input)
  const { multiSite, sites: configured } = listConfiguredSites(config)
  const decls = await resolveVisiblePendingDecls(plugins)

  return db.transaction(
    async (tx) => {
      const txSql = (tx as unknown as { session?: { client?: MetricsSql } }).session?.client
      if (typeof txSql !== 'function') {
        throw new Error('Drizzle transaction session client is unavailable')
      }
      if (!multiSite) {
        const deploymentDashboard = await readAdminDashboardInternal(tx, txSql, { range }, now)
        // 单站部署：deploymentPending 返回完整待处理项（含 refunds 等），不遗漏任何按站声明项
        const deploymentPending = await evaluatePendingInTx(tx, decls, (sp, decl) => decl.count(sp))
        return {
          siteScopeVersion: 1 as const,
          multiSite: false,
          sites: [],
          deploymentDashboard,
          deploymentPending,
          unassignedPending: [],
          unassignedHistory: false,
          laggingSites: [],
          partialCoverage: false,
        }
      }

      const siteIds = configured.map((entry) => entry.id)
      const yesterday = addDays(now.toISOString().slice(0, 10), -1)
      const [deploymentAnchor, siteAnchors] = await Promise.all([
        anchor(tx, now),
        anchorsForSites(tx, txSql, now, siteIds),
      ])
      const nonEmptySites = siteIds.filter((id) => (siteAnchors.get(id)?.latest ?? null) !== null)

      // 共同日只在「有过行」的范围（部署 + 非空已配置分站）间求真正都有行的最大日期（≤ 昨天）；
      // 空站（从未有过汇总行）列入 laggingSites，不拖垮其余有数据范围的共同日。
      let commonDay: string | null = null
      if (deploymentAnchor.latest !== null) {
        if (nonEmptySites.length === 0) {
          commonDay = deploymentAnchor.latest
        } else {
          const [commonRow] = await txSql<{ day: string | null }[]>`
            select max(day)::text as day from (
              select s.day
              from metrics_daily_site s
              join metrics_daily d on d.day = s.day
              where s.site in ${txSql([...nonEmptySites])}
                and s.day <= ${yesterday}::date
              group by s.day
              having count(*) = ${nonEmptySites.length}
            ) common`
          commonDay = commonRow?.day ?? null
        }
      }

      const allLatests = [
        deploymentAnchor.latest,
        ...siteIds.map((id) => siteAnchors.get(id)?.latest ?? null),
      ].filter((value): value is string => value !== null)
      const maxLatest =
        allLatests.length > 0
          ? allLatests.reduce((latest, current) => (current > latest ? current : latest))
          : null

      const laggingSites: string[] = []
      if (commonDay === null) {
        laggingSites.push(...siteIds)
      } else {
        for (const siteId of siteIds) {
          const siteLatest = siteAnchors.get(siteId)?.latest ?? null
          if (siteLatest === null || (maxLatest !== null && siteLatest < maxLatest)) {
            laggingSites.push(siteId)
          }
        }
      }
      const partialCoverage =
        commonDay === null ||
        laggingSites.length > 0 ||
        (maxLatest !== null && commonDay < maxLatest)

      const siteDecls = decls.filter(isSitePendingDecl)
      const deploymentDecls = decls.filter((decl) => !isSitePendingDecl(decl))

      if (commonDay === null) {
        const fallbackEnd = yesterday
        const from = addDays(fallbackEnd, 1 - range)
        const latestRetWeek = latestCohortWeek(fallbackEnd)
        const retentionWeeks = [21, 14, 7, 0].map((days) => addDays(latestRetWeek, -days))
        const unassignedHistory = await hasUnassignedHistory(tx, from, fallbackEnd, retentionWeeks)
        const deploymentDashboard = unreadyDashboard(range, fallbackEnd, deploymentAnchor)
        const siteDashboards = configured.map((entry) =>
          unreadyDashboard(
            range,
            fallbackEnd,
            siteAnchors.get(entry.id) ?? {
              end: fallbackEnd,
              latest: null,
              first: null,
              firstUser: null,
            },
            entry.id,
            unassignedHistory,
          ),
        )
        const deploymentPending = await evaluatePendingInTx(tx, deploymentDecls, (sp, decl) =>
          decl.count(sp),
        )
        const sitePendings: AdminPendingItem[][] = []
        for (const entry of configured) {
          sitePendings.push(
            await evaluatePendingInTx(tx, siteDecls, (sp, decl) => decl.count(sp, entry.id)),
          )
        }
        const unassignedPending = await evaluatePendingInTx(tx, siteDecls, (sp, decl) =>
          decl.countUnassigned(sp, siteIds),
        )
        return {
          siteScopeVersion: 1 as const,
          multiSite: true,
          sites: configured.map((entry, index) => ({
            ...entry,
            dashboard: siteDashboards[index] as AdminDashboard,
            pending: sitePendings[index] ?? [],
          })),
          deploymentDashboard,
          deploymentPending,
          unassignedPending,
          unassignedHistory,
          laggingSites,
          partialCoverage,
        }
      }

      const commonEnd = commonDay
      const from = addDays(commonEnd, 1 - range)
      const previousFrom = addDays(from, -range)
      const bucket = range === 90 ? 'week' : 'day'
      const latestRetWeek = latestCohortWeek(commonEnd)
      const retentionWeeks = [21, 14, 7, 0].map((days) => addDays(latestRetWeek, -days))
      const retentionFrom = retentionWeeks[0] ?? addDays(latestRetWeek, -21)
      const fetchFrom = previousFrom < retentionFrom ? previousFrom : retentionFrom
      const endExclusive = dayStart(addDays(commonEnd, 1))

      // 多站单次批量查询：避免 N 个站点在事务内串行重复扫表，并同步读取部署日表以核对共同日漏斗水位
      const [
        allSiteDaily,
        allSiteCohort,
        digestsBySite,
        payingNowBySite,
        payingBeforeBySite,
        payingBucketsBySite,
        unassignedHistory,
        deploymentDaily,
        deploymentCohort,
        deploymentDigests,
        deploymentPayingNow,
        deploymentPayingBefore,
        deploymentPayingBuckets,
      ] = await Promise.all([
        tx
          .select({
            site: metricsDailySite.site,
            row: metricsDailySite,
            check: sql<string>`${sql.raw(funnelCheckText('metrics_daily_site'))}`,
          })
          .from(metricsDailySite)
          .where(
            and(
              inArray(metricsDailySite.site, siteIds),
              gte(metricsDailySite.day, fetchFrom),
              lte(metricsDailySite.day, commonEnd),
            ),
          ),
        tx
          .select()
          .from(metricsCohortWeeklySite)
          .where(
            and(
              inArray(metricsCohortWeeklySite.site, siteIds),
              inArray(metricsCohortWeeklySite.cohortWeek, retentionWeeks),
            ),
          ),
        populationDigestsBySite(txSql, previousFrom, commonEnd, siteIds, false),
        countPayingUsersGrouped(txSql, dayStart(from), endExclusive, siteIds),
        countPayingUsersGrouped(txSql, dayStart(previousFrom), dayStart(from), siteIds),
        countPayingUsersByBucketGrouped(txSql, dayStart(from), endExclusive, bucket, siteIds),
        hasUnassignedHistory(tx, from, commonEnd, retentionWeeks),
        tx
          .select({
            row: metricsDaily,
            check: sql<string>`${sql.raw(funnelCheckText('metrics_daily'))}`,
          })
          .from(metricsDaily)
          .where(and(gte(metricsDaily.day, fetchFrom), lte(metricsDaily.day, commonEnd))),
        tx
          .select()
          .from(metricsCohortWeekly)
          .where(inArray(metricsCohortWeekly.cohortWeek, retentionWeeks)),
        populationDigests(txSql, previousFrom, commonEnd),
        countPayingUsers(txSql, dayStart(from), endExclusive),
        countPayingUsers(txSql, dayStart(previousFrom), dayStart(from)),
        countPayingUsersByBucket(txSql, dayStart(from), endExclusive, bucket),
      ])

      const dailyBySite = new Map<string, ReadDailyRow[]>(siteIds.map((id) => [id, []]))
      for (const entry of allSiteDaily) {
        dailyBySite.get(entry.site)?.push({ row: entry.row, check: entry.check })
      }
      const cohortBySite = new Map<string, (typeof allSiteCohort)[number][]>(
        siteIds.map((id) => [id, []]),
      )
      for (const cell of allSiteCohort) {
        cohortBySite.get(cell.site)?.push(cell)
      }

      // 校验共同日各非空范围的漏斗水位 funnelThrough 一致：落后或按更晚日期刷新过漏斗的范围给 null，
      // 防止某范围在共同日上展示更晚时刻的漏斗激活/付费转化。
      const commonFunnelMarks: number[] = []
      const deployCommonRow = deploymentDaily.find(({ row }) => row.day === commonEnd)?.row
      if (deployCommonRow?.funnelThrough) {
        commonFunnelMarks.push(deployCommonRow.funnelThrough.getTime())
      }
      for (const siteId of nonEmptySites) {
        const siteCommonRow = (dailyBySite.get(siteId) ?? []).find(
          ({ row }) => row.day === commonEnd,
        )?.row
        if (siteCommonRow?.funnelThrough) {
          commonFunnelMarks.push(siteCommonRow.funnelThrough.getTime())
        }
      }
      const minFunnelThrough =
        commonFunnelMarks.length > 0 ? Math.min(...commonFunnelMarks) : undefined
      const expectedFunnelThrough =
        maxLatest !== null && commonEnd < maxLatest
          ? minFunnelThrough !== undefined
            ? Math.min(minFunnelThrough, endExclusive.getTime())
            : endExclusive.getTime()
          : minFunnelThrough

      const deploymentDashboard = await readAdminDashboardInternal(
        tx,
        txSql,
        {
          range,
          anchorEnd: commonEnd,
          expectedFunnelThrough,
          prefetched: {
            anchor: deploymentAnchor,
            read: deploymentDaily,
            payingNow: deploymentPayingNow,
            payingBefore: deploymentPayingBefore,
            payingBuckets: deploymentPayingBuckets,
            digests: deploymentDigests,
            retentionCells: deploymentCohort,
          },
        },
        now,
      )

      const siteDashboards: AdminDashboard[] = []
      for (const entry of configured) {
        const siteAnchor = siteAnchors.get(entry.id) ?? {
          end: commonEnd,
          latest: null,
          first: null,
          firstUser: null,
        }
        siteDashboards.push(
          await readAdminDashboardInternal(
            tx,
            txSql,
            {
              range,
              site: entry.id,
              anchorEnd: commonEnd,
              expectedFunnelThrough,
              unassignedHistoryOverride: unassignedHistory,
              prefetched: {
                anchor: siteAnchor,
                read: dailyBySite.get(entry.id) ?? [],
                payingNow: payingNowBySite.get(entry.id) ?? 0,
                payingBefore: payingBeforeBySite.get(entry.id) ?? 0,
                payingBuckets: payingBucketsBySite.get(entry.id) ?? new Map(),
                digests: digestsBySite.get(entry.id) ?? new Map(),
                retentionCells: cohortBySite.get(entry.id) ?? [],
              },
            },
            now,
          ),
        )
      }

      const deploymentPending = await evaluatePendingInTx(tx, deploymentDecls, (sp, decl) =>
        decl.count(sp),
      )
      const sitePendings: AdminPendingItem[][] = []
      for (const entry of configured) {
        sitePendings.push(
          await evaluatePendingInTx(tx, siteDecls, (sp, decl) => decl.count(sp, entry.id)),
        )
      }
      const unassignedPending = await evaluatePendingInTx(tx, siteDecls, (sp, decl) =>
        decl.countUnassigned(sp, siteIds),
      )

      return {
        siteScopeVersion: 1 as const,
        multiSite: true,
        sites: configured.map((entry, index) => ({
          ...entry,
          dashboard: siteDashboards[index] as AdminDashboard,
          pending: sitePendings[index] ?? [],
        })),
        deploymentDashboard,
        deploymentPending,
        unassignedPending,
        unassignedHistory,
        laggingSites,
        partialCoverage,
      }
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  )
}

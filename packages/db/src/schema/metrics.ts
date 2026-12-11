import {
  bigint,
  date,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
} from 'drizzle-orm/pg-core'

/** 币种 → 最小单位金额 */
export type MetricsMoney = Record<string, number>

/**
 * 当前汇总口径的版本；小于它的历史行由每日汇总分批补算（admin-charts-console 决策 2）。
 * 4：测试账号与管理员不计入（exclude-test-accounts-from-metrics），取代第 3 版的自我发放规则
 */
export const METRICS_VERSION = 4

/** UTC 日级指标；金额单位为 cents，按币种保留，避免隐式汇率换算。 */
export const metricsDaily = pgTable('metrics_daily', {
  day: date('day').primaryKey(),
  registrations: integer('registrations').notNull(),
  totalUsers: integer('total_users').notNull(),
  totalWorkspaces: integer('total_workspaces').notNull(),
  paidWorkspaces: integer('paid_workspaces').notNull(),
  /**
   * 记付费空间快照那一刻的空间数，付费转化的分母：总空间数会随名单重算，快照不会，两者不能相除。
   * 为空表示由旧版本任务写入、还没重算过，这时 total_workspaces 就是同一次写入的值；
   * 补缺的历史天没有快照，记 0，转化为空
   */
  snapshotWorkspaces: integer('snapshot_workspaces'),
  /**
   * 与 snapshot_workspaces 同一次写入的付费空间数。旧版本任务覆写 paid_workspaces 时不改它，
   * 二者不等说明分子分母不是同一次快照，付费转化为空
   */
  snapshotPaidWorkspaces: integer('snapshot_paid_workspaces'),
  mrrByCurrency: jsonb('mrr_by_currency').$type<MetricsMoney>().notNull(),
  creditsConsumed: bigint('credits_consumed', { mode: 'number' }).notNull(),
  dailyGrantCount: integer('daily_grant_count').notNull().default(0),
  dailyGrantCredits: bigint('daily_grant_credits', { mode: 'number' }).notNull().default(0),
  overageAbsorbed: bigint('overage_absorbed', { mode: 'number' }).notNull(),
  overageByModel: jsonb('overage_by_model').$type<Record<string, number>>().notNull(),
  textCompleted: integer('text_completed').notNull(),
  textFailed: integer('text_failed').notNull(),
  textAborted: integer('text_aborted').notNull(),
  // 版本 1 的行未统计媒体任务（null）；版本 2 起写入当日结束的图片 / 视频任务数。
  mediaSucceeded: integer('media_succeeded'),
  mediaFailed: integer('media_failed'),
  // 版本 2 起：按付款时间计的毛收入与按退款时间计的退款，按原付款类型分为一次性与订阅。
  revenueOneTime: jsonb('revenue_one_time').$type<MetricsMoney>().notNull().default({}),
  revenueSubscription: jsonb('revenue_subscription').$type<MetricsMoney>().notNull().default({}),
  refundsOneTime: jsonb('refunds_one_time').$type<MetricsMoney>().notNull().default({}),
  refundsSubscription: jsonb('refunds_subscription').$type<MetricsMoney>().notNull().default({}),
  /** 当日有净实付的去重用户；区间人数不能逐日相加，由读取方现算 */
  payingUsers: integer('paying_users').notNull().default(0),
  /** 当日发放与调增的积分（grant / adjust 中 delta > 0） */
  creditsGranted: bigint('credits_granted', { mode: 'number' }).notNull().default(0),
  /** 当日注册的用户中至今有过成功生成 / 净实付的人数；每次汇总刷新近 90 天 */
  cohortActivated: integer('cohort_activated').notNull().default(0),
  cohortPaid: integer('cohort_paid').notNull().default(0),
  // 漏斗刷新到的截止时间；为空表示这一注册日从没刷新过，转化按缺值处理
  funnelThrough: timestamp('funnel_through', { withTimezone: true }),
  /** 漏斗核实标记 `<名单摘要>:<校验值>`（packages/db/src/metrics.ts 的 funnelCheck）；为空表示无法确认口径 */
  funnelDigest: text('funnel_digest'),
  metricsVersion: smallint('metrics_version').notNull().default(1),
  /**
   * 算这一行时的不计入名单摘要（当天结束前注册、当前不计入统计的账号，见 packages/db/src/metrics.ts）；
   * 与现算的不一致（含为空）时这一行按过期补算（exclude-test-accounts-from-metrics 决策 3）
   */
  populationDigest: text('population_digest'),
  dataThrough: timestamp('data_through', { withTimezone: true }).notNull(),
  computedAt: timestamp('computed_at', { withTimezone: true }).notNull().defaultNow(),
})
export type MetricsDaily = typeof metricsDaily.$inferSelect

/**
 * 按 ISO 周（周一起）的注册同期群留存：第 week_offset 周仍活跃的人数。
 * 每次汇总重算近 12 个注册周的第 1–4 周，尚未过完的周不写行。
 */
export const metricsCohortWeekly = pgTable(
  'metrics_cohort_weekly',
  {
    cohortWeek: date('cohort_week').notNull(),
    weekOffset: smallint('week_offset').notNull(),
    cohortSize: integer('cohort_size').notNull(),
    retained: integer('retained').notNull(),
    /** 算这一格时的不计入名单摘要（注册周最后一天）；名单与人群人数不变时保留原值 */
    populationDigest: text('population_digest'),
    dataThrough: timestamp('data_through', { withTimezone: true }).notNull(),
    computedAt: timestamp('computed_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.cohortWeek, t.weekOffset] })],
)
export type MetricsCohortWeekly = typeof metricsCohortWeekly.$inferSelect

/**
 * 同部署多站的分站 UTC 日级指标：结构与 `metrics_daily` 一致，主键为 `(day, site)`。
 * 单站项目不写此表；多站项目按已配置站点 ID 分别汇总，存在未归属历史数据时另写 `__unassigned__`。
 */
export const metricsDailySite = pgTable(
  'metrics_daily_site',
  {
    day: date('day').notNull(),
    site: text('site').notNull(),
    registrations: integer('registrations').notNull(),
    totalUsers: integer('total_users').notNull(),
    totalWorkspaces: integer('total_workspaces').notNull(),
    paidWorkspaces: integer('paid_workspaces').notNull(),
    snapshotWorkspaces: integer('snapshot_workspaces'),
    snapshotPaidWorkspaces: integer('snapshot_paid_workspaces'),
    mrrByCurrency: jsonb('mrr_by_currency').$type<MetricsMoney>().notNull(),
    creditsConsumed: bigint('credits_consumed', { mode: 'number' }).notNull(),
    dailyGrantCount: integer('daily_grant_count').notNull().default(0),
    dailyGrantCredits: bigint('daily_grant_credits', { mode: 'number' }).notNull().default(0),
    overageAbsorbed: bigint('overage_absorbed', { mode: 'number' }).notNull(),
    overageByModel: jsonb('overage_by_model').$type<Record<string, number>>().notNull(),
    textCompleted: integer('text_completed').notNull(),
    textFailed: integer('text_failed').notNull(),
    textAborted: integer('text_aborted').notNull(),
    mediaSucceeded: integer('media_succeeded'),
    mediaFailed: integer('media_failed'),
    revenueOneTime: jsonb('revenue_one_time').$type<MetricsMoney>().notNull().default({}),
    revenueSubscription: jsonb('revenue_subscription').$type<MetricsMoney>().notNull().default({}),
    refundsOneTime: jsonb('refunds_one_time').$type<MetricsMoney>().notNull().default({}),
    refundsSubscription: jsonb('refunds_subscription').$type<MetricsMoney>().notNull().default({}),
    payingUsers: integer('paying_users').notNull().default(0),
    creditsGranted: bigint('credits_granted', { mode: 'number' }).notNull().default(0),
    cohortActivated: integer('cohort_activated').notNull().default(0),
    cohortPaid: integer('cohort_paid').notNull().default(0),
    funnelThrough: timestamp('funnel_through', { withTimezone: true }),
    funnelDigest: text('funnel_digest'),
    metricsVersion: smallint('metrics_version').notNull().default(1),
    populationDigest: text('population_digest'),
    dataThrough: timestamp('data_through', { withTimezone: true }).notNull(),
    computedAt: timestamp('computed_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.day, t.site] }),
    index('metrics_daily_site_site_day_idx').on(t.site, t.day),
  ],
)
export type MetricsDailySite = typeof metricsDailySite.$inferSelect

/**
 * 同部署多站的分站按周留存：结构与 `metrics_cohort_weekly` 一致，主键为 `(cohort_week, week_offset, site)`。
 */
export const metricsCohortWeeklySite = pgTable(
  'metrics_cohort_weekly_site',
  {
    cohortWeek: date('cohort_week').notNull(),
    weekOffset: smallint('week_offset').notNull(),
    site: text('site').notNull(),
    cohortSize: integer('cohort_size').notNull(),
    retained: integer('retained').notNull(),
    populationDigest: text('population_digest'),
    dataThrough: timestamp('data_through', { withTimezone: true }).notNull(),
    computedAt: timestamp('computed_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.cohortWeek, t.weekOffset, t.site] })],
)
export type MetricsCohortWeeklySite = typeof metricsCohortWeeklySite.$inferSelect

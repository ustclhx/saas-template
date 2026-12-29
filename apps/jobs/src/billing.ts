// biome-ignore-all lint/plugin: Cross-workspace system audit markers have no workspace owner.
import {
  COMPENSATION_LIMIT,
  CREDIT_EXPIRATION_CAP,
  type CronFailure,
  checkDailyRuns,
  claimDailyRun,
  cleanupSignupBonusIpClaims,
  clearResolvedRefundContacts,
  createPaymentRuntime,
  type DailyRunAlert,
  flushRefundNotifications,
  HOLD_SWEEP_CAP,
  type PaymentRuntimeEnv,
  REFUND_CONTACT_CLEANUP_CAP,
  REFUND_NOTIFICATION_LIMIT,
  runAnnualGrants,
  runCreditExpiration,
  runCreditReconciliation,
  runHoldSweep,
  runPendingCompensations,
  runSubscriptionReconciliation,
  SIGNUP_BONUS_IP_CLAIM_CLEANUP_CAP,
  SIGNUP_BONUS_IP_CLAIM_RETENTION_DAYS,
  SIGNUP_BONUS_NETWORK_WINDOW_DAYS,
  SUBSCRIPTION_CALL_TIMEOUT_MS,
  SUBSCRIPTION_CANCEL_CAP,
  SUBSCRIPTION_RECONCILIATION_BUDGET_MS,
  type SubscriptionNotice,
} from '@saas/billing'
import { plausibleSite } from '@saas/config'
import { auditLog, type BillingDailyJobOutcome, type Database, webhookEvent } from '@saas/db'
import type { EmailQueueMessage } from '@saas/email/queue'
import type { DatabaseAccess, KeyValueStore, QueueProducer } from '@saas/platform'
import {
  type BulkJobDefinition,
  bulkJobOutcome,
  defineBulkJob,
  utcDay,
} from '@saas/shared/bulk-job'
import { log } from '@saas/shared/log'
import { and, asc, eq, inArray, notExists, sql } from 'drizzle-orm'
import templateConfig from '../../../template.config.ts'
import { enqueueOperations, runBulkJob, type WithGuard } from './bulk-jobs.ts'
import type { ServerAnalyticsTarget } from './notifications/analytics.ts'
import type { OperationsEvent } from './notifications/operations.ts'

export const BILLING_HOURLY_CRON = '0 * * * *'
export const BILLING_RETRY_CRON = '*/10 * * * *'
export const BILLING_DAILY_CRON = '0 4 * * *'
export const BILLING_POSTPROCESS_ACTION = 'billing.webhook_postprocessed'
export const BILLING_RECOVERY_LIMIT = 100
export interface BillingEnv {
  config: Readonly<PaymentRuntimeEnv>
  db: DatabaseAccess
  cache: KeyValueStore
  emailQueue: QueueProducer<EmailQueueMessage>
  eventsQueue?: QueueProducer<unknown>
  /** 服务端埋点目标；未配置时事件被确认丢弃，付款真相仍在数据库 */
  analytics?: ServerAnalyticsTarget | null
}

/** Cloudflare 与 Node 入口共用：模板关闭、未配置或缺站点地址时不投递。 */
export function serverAnalyticsTarget(env: {
  APP_URL?: string | undefined
  PLAUSIBLE_DOMAIN?: string | undefined
  PLAUSIBLE_HOST?: string | undefined
  PLAUSIBLE_SITES?: string | undefined
}): ServerAnalyticsTarget | null {
  const site = plausibleSite(templateConfig.features.analytics, env)
  return site && env.APP_URL ? { site, appUrl: env.APP_URL } : null
}

// Bindings and database clients belong to each invocation, never to module state.
// 返回的对象不得含 workspaceIds：scripts/check-cleanup-scope.mjs 的生产方向规则只认调用处字面写出的
// workspaceIds，整体传入本对象时查不出来。
export function createBillingContext(env: BillingEnv) {
  const db = env.db.business()
  const { providers } = createPaymentRuntime(env.config, templateConfig.billing.providers, {
    appId: templateConfig.billing.appId,
    cache: env.cache,
    db,
  })
  return {
    db,
    providers,
    mail: {
      db,
      queue: {
        async send(message: EmailQueueMessage) {
          await env.emailQueue.send(message)
        },
      },
      appName: templateConfig.app.name,
      supportEmail: templateConfig.app.supportEmail,
    },
  }
}
type BillingContext = ReturnType<typeof createBillingContext>
type JobResult =
  | { failures?: readonly unknown[]; failed?: number; incomplete?: boolean }
  | { cleared: number }

/** Attempt independent jobs even if one fails; expose only job names and failure counts. */
export async function runBillingJobs(jobs: readonly [string, () => Promise<JobResult>][]) {
  const failures: string[] = []
  for (const [name, run] of jobs) {
    try {
      const result = await run()
      const count = ('failures' in result ? result.failures?.length : 0) ?? 0
      const failed = ('failed' in result ? result.failed : 0) ?? 0
      if (count + failed > 0) failures.push(`${name} (${count + failed})`)
    } catch {
      failures.push(name)
    }
  }
  if (failures.length) throw new Error(`Billing jobs failed: ${failures.join(', ')}`)
}

async function completed(db: Database, deliveryId: string) {
  const [marker] = await db
    .select({ id: auditLog.id })
    .from(auditLog)
    .where(and(eq(auditLog.targetId, deliveryId), eq(auditLog.action, BILLING_POSTPROCESS_ACTION)))
  return Boolean(marker)
}

/** Read committed deliveries only: no normalization, webhook replay, payment or credit writes. */
export async function postprocessBillingDelivery(context: BillingContext, deliveryId: string) {
  const [delivery] = await context.db
    .select()
    .from(webhookEvent)
    .where(eq(webhookEvent.id, deliveryId))
  if (!delivery || !['processed', 'ignored'].includes(delivery.status))
    throw new Error('Billing delivery is not committed')
  if (await completed(context.db, deliveryId)) return
  // Queue acceptance must precede the marker; failed external sends remain recoverable.
  await runBillingJobs([
    ['refund_notifications', () => flushRefundNotifications(context.mail)],
    ['compensation', () => runPendingCompensations(context)],
  ])
  await context.db.insert(auditLog).values({
    action: BILLING_POSTPROCESS_ACTION,
    targetType: 'webhook_event',
    targetId: deliveryId,
  })
}

export async function recoverBillingDeliveries(context: BillingContext) {
  const rows = await context.db
    .select({ id: webhookEvent.id })
    .from(webhookEvent)
    .where(
      and(
        inArray(webhookEvent.status, ['processed', 'ignored']),
        notExists(
          context.db
            .select({ id: auditLog.id })
            .from(auditLog)
            .where(
              and(
                eq(auditLog.targetId, sql`${webhookEvent.id}::text`),
                eq(auditLog.action, BILLING_POSTPROCESS_ACTION),
              ),
            ),
        ),
      ),
    )
    .orderBy(asc(webhookEvent.processedAt), asc(webhookEvent.id))
    .limit(BILLING_RECOVERY_LIMIT)
  const failures: string[] = []
  for (const row of rows) {
    try {
      await postprocessBillingDelivery(context, row.id)
    } catch {
      failures.push(row.id)
    }
  }
  // 取满一轮上限说明可能还有积压：结果日志记为提前结束。任务声明为 kind: 'none'，不发上限告警。
  return {
    failures,
    guard: bulkJobOutcome({ processed: rows.length, cap: BILLING_RECOVERY_LIMIT }),
  }
}

export interface BillingScheduleFeatures {
  billing: boolean
  credits: boolean
}

/** 每轮最多发送的对账失败明细告警；其余合并为一条汇总（add-ops-safeguards D2 #9） */
export const RECONCILIATION_ALERT_CAP = 10

/**
 * 对账告警：每轮最多 10 条明细，超出部分在本轮结束时合并为 1 条含失败总数的汇总。
 * sourceId 只由「对账 + 计划日（UTC）+ 序号」组成，当天重跑或重放产生相同的 sourceId，
 * 运维通知消费者按审计标记跳过，因此每天最多 10 条明细与 1 条汇总。
 */
export function reconciliationAlerts(
  eventsQueue: QueueProducer<unknown> | undefined,
  day: string,
  cap = RECONCILIATION_ALERT_CAP,
) {
  let total = 0
  return {
    alert: async (failure: Pick<CronFailure, 'workspaceId'>) => {
      total++
      if (total > cap) return
      await enqueueOperations(eventsQueue, [
        {
          event: 'reconciliation.failed',
          sourceId: `reconciliation:${day}:${total}`,
          workspaceId: failure.workspaceId,
        },
      ])
    },
    async flush() {
      if (total <= cap) return
      log.warn('job.cap_reached', { job: 'reconciliation_alerts', processed: cap, total })
      await enqueueOperations(eventsQueue, [
        { event: 'reconciliation.failed', sourceId: `reconciliation:${day}:summary`, count: total },
      ])
    },
  }
}

/** 没跑完的告警：每个 UTC 日一条，自己收尾时发的与每小时检查补发的共用同一个来源编号 */
export function dailyRunAlert(eventsQueue: QueueProducer<unknown> | undefined): DailyRunAlert {
  return ({ day, unfinished }) =>
    enqueueOperations(eventsQueue, [
      { event: 'billing.daily_incomplete', sourceId: `billing_daily:${day}`, count: unfinished },
    ])
}

/**
 * 订阅对账里需要人处理的情况：来源编号末尾是 UTC 日，同一来源每个渠道每天最多送达一条。
 * 逐条明细与其他对账告警一样每类最多 10 条，超出时加一条总数。
 */
export function subscriptionNotices(eventsQueue: QueueProducer<unknown> | undefined, day: string) {
  const each = (
    event: 'reconciliation.subscription_missing' | 'reconciliation.cancel_unconfirmed',
    source: string,
    subscriptions: readonly { subscriptionId: string; workspaceId: string }[],
  ): OperationsEvent[] => [
    ...subscriptions.slice(0, RECONCILIATION_ALERT_CAP).map(({ subscriptionId, workspaceId }) => ({
      event,
      sourceId: `${source}:${subscriptionId}:${day}`,
      workspaceId,
    })),
    ...(subscriptions.length > RECONCILIATION_ALERT_CAP
      ? [{ event, sourceId: `${source}:summary:${day}`, count: subscriptions.length }]
      : []),
  ]
  return (notice: SubscriptionNotice) => {
    switch (notice.kind) {
      case 'missing':
        return enqueueOperations(
          eventsQueue,
          each('reconciliation.subscription_missing', 'subscription_missing', notice.subscriptions),
        )
      case 'cancel_unconfirmed':
        return enqueueOperations(
          eventsQueue,
          each('reconciliation.cancel_unconfirmed', 'cancel_unconfirmed', notice.subscriptions),
        )
      case 'provider_mismatch':
        return enqueueOperations(eventsQueue, [
          {
            event: 'reconciliation.provider_mismatch',
            sourceId: `provider_mismatch:${notice.provider}:${day}`,
            count: notice.count,
          },
        ])
      case 'test_missing':
        return enqueueOperations(eventsQueue, [
          {
            event: 'reconciliation.test_subscriptions_missing',
            // 数量写进来源编号：同一天数量又变了还能再报一条
            sourceId: `test_subscriptions_missing:${notice.count}:${day}`,
            count: notice.count,
          },
        ])
    }
  }
}

interface BillingJobContext {
  db: Database
  /** 未启用支付时为空；requires 含 billing 的任务才会运行 */
  billing: BillingContext | undefined
  now: Date
  alert: (failure: CronFailure) => Promise<void>
  notify: (notice: SubscriptionNotice) => Promise<boolean>
  /** 每日任务续租；已被另一轮接管时抛错 */
  renew: () => Promise<void>
}
type BillingJob = BulkJobDefinition<BillingJobContext, JobResult & WithGuard> & {
  readonly cron: string
  readonly requires: readonly ('billing' | 'credits')[]
}

function payments(context: BillingJobContext) {
  if (!context.billing) throw new Error('Billing context unavailable')
  return context.billing
}

/**
 * 计费子任务的唯一登记处：runBillingSchedule 只遍历这个数组，守卫测试（bulk-jobs.guard.test.ts）
 * 也从这里枚举，与 docs/bulk-jobs.md 双向核对。数组顺序即同一触发器内的执行顺序。
 */
export const BILLING_JOBS: readonly BillingJob[] = [
  {
    ...defineBulkJob<BillingJobContext, JobResult & WithGuard>({
      id: 'credit_expiration',
      safety: {
        kind: 'destroy-credit',
        cap: CREDIT_EXPIRATION_CAP,
        capUnit: '空间',
        order: '最早到期批次的 expires_at 升序，再按空间 ID',
        timeGuard:
          '数据库时钟为基准、应用时钟偏差 ≤5 分钟；只处理 expires_at 在下限与基准之间的批次',
      },
      run: (c) => runCreditExpiration(c.db, c.now),
    }),
    cron: BILLING_HOURLY_CRON,
    requires: ['credits'],
  },
  {
    ...defineBulkJob<BillingJobContext, JobResult & WithGuard>({
      id: 'annual_grants',
      safety: {
        kind: 'none',
        reason:
          '发放年付月度积分；同事务内的追溯过期只作用于本轮发放的空间，过期语义与 credit_expiration 相同',
      },
      run: (c) =>
        runAnnualGrants(payments(c).db, c.now, {
          subscriptionCreditGraceHours: templateConfig.billing.subscriptionCreditGraceHours,
        }),
    }),
    cron: BILLING_HOURLY_CRON,
    requires: ['credits', 'billing'],
  },
  {
    ...defineBulkJob<BillingJobContext, JobResult & WithGuard>({
      id: 'hold_sweep',
      safety: {
        kind: 'destroy-credit',
        cap: HOLD_SWEEP_CAP,
        capUnit: '条预扣',
        order: 'expires_at 升序，再按 ID',
        timeGuard:
          '数据库时钟为基准、应用时钟偏差 ≤5 分钟；只处理 expires_at 在下限与基准之间的预扣',
      },
      run: (c) => runHoldSweep(c.db, c.now),
    }),
    cron: BILLING_RETRY_CRON,
    requires: ['credits'],
  },
  {
    ...defineBulkJob<BillingJobContext, JobResult & WithGuard>({
      id: 'delivery_recovery',
      safety: {
        kind: 'none',
        reason: `只补跑已提交 webhook 的后处理（每轮 ${BILLING_RECOVERY_LIMIT} 条）；其中的退款邮件与补偿取消由 refund_notifications、compensation 各自的上限与时间防护约束`,
      },
      run: (c) => recoverBillingDeliveries(payments(c)),
    }),
    cron: BILLING_RETRY_CRON,
    requires: ['billing'],
  },
  {
    ...defineBulkJob<BillingJobContext, JobResult & WithGuard>({
      id: 'compensation',
      safety: {
        kind: 'external-write',
        cap: COMPENSATION_LIMIT,
        capUnit: '个补偿任务',
        order: 'created_at 升序，再按 ID',
        timeGuard:
          '数据库时钟为基准、应用时钟偏差 ≤5 分钟；只领取 created_at 在下限与基准之间的任务',
      },
      run: (c) => runPendingCompensations(payments(c)),
    }),
    cron: BILLING_RETRY_CRON,
    requires: ['billing'],
  },
  {
    ...defineBulkJob<BillingJobContext, JobResult & WithGuard>({
      id: 'refund_notifications',
      safety: {
        kind: 'send',
        cap: REFUND_NOTIFICATION_LIMIT,
        capUnit: '封邮件',
        order: 'updated_at 升序，再按 ID',
        timeGuard:
          '数据库时钟为基准、应用时钟偏差 ≤5 分钟；只发送 updated_at 在下限与基准之间的申请',
      },
      run: (c) => flushRefundNotifications(payments(c).mail),
    }),
    cron: BILLING_RETRY_CRON,
    requires: ['billing'],
  },
  // 每日触发器的顺序：只访问本地数据库的几项在前，要逐条读取支付平台、可能很慢的订阅对账在最后，
  // 到时限也不影响前面几项。
  {
    ...defineBulkJob<BillingJobContext, JobResult & WithGuard>({
      id: 'refund_contact_cleanup',
      safety: {
        kind: 'delete',
        cap: REFUND_CONTACT_CLEANUP_CAP,
        capUnit: '条联系邮箱',
        order: '处理完成时间升序，再按 ID',
        timeGuard: `截止时间 = 数据库时钟 − 30 天（最小保留期 1 天），偏差 ≤5 分钟；完成时间早于下限的行不清空并告警`,
      },
      run: (c) => clearResolvedRefundContacts(payments(c).db, c.now),
    }),
    cron: BILLING_DAILY_CRON,
    requires: ['billing'],
  },
  {
    ...defineBulkJob<BillingJobContext, JobResult & WithGuard>({
      id: 'signup_bonus_ip_claim_cleanup',
      safety: {
        kind: 'delete',
        cap: SIGNUP_BONUS_IP_CLAIM_CLEANUP_CAP,
        capUnit: '条网段摘要',
        order: 'created_at 升序，再按用户 ID',
        timeGuard: `截止时间 = 数据库时钟 − ${SIGNUP_BONUS_IP_CLAIM_RETENTION_DAYS} 天（最小保留期 ${SIGNUP_BONUS_NETWORK_WINDOW_DAYS} 天，不短于计数窗口），偏差 ≤5 分钟；created_at 早于下限的行不删除并告警`,
      },
      run: (c) => cleanupSignupBonusIpClaims(c.db, c.now),
    }),
    cron: BILLING_DAILY_CRON,
    requires: ['credits'],
  },
  {
    ...defineBulkJob<BillingJobContext, JobResult & WithGuard>({
      id: 'credit_reconciliation',
      safety: {
        kind: 'send',
        cap: RECONCILIATION_ALERT_CAP,
        capUnit: '条明细告警（与 subscription_reconciliation 共用）',
        order: '一次查完全部空间；有差异的按空间 ID 复核与告警',
        timeGuard: '不按时间处理数据；告警 sourceId 为「对账 + UTC 日 + 序号」，当天重跑不重复发送',
      },
      run: (c) => runCreditReconciliation(c.db, { alert: c.alert }),
    }),
    cron: BILLING_DAILY_CRON,
    requires: ['credits'],
  },
  {
    ...defineBulkJob<BillingJobContext, JobResult & WithGuard>({
      id: 'subscription_reconciliation',
      safety: {
        kind: 'external-write',
        cap: SUBSCRIPTION_CANCEL_CAP,
        capUnit: '次外部取消',
        order:
          '到期取消按 current_period_end 升序，再按 ID，没确认取消的随后只读核查，上次超时或没执行成的排最后并轮流；其余按 ID 从上次停下的位置往后同步',
        timeGuard: `整段 ${SUBSCRIPTION_RECONCILIATION_BUDGET_MS / 60_000} 分钟、单次远端调用 ${SUBSCRIPTION_CALL_TIMEOUT_MS / 1000} 秒，没处理完的下一轮接着做；数据库时钟为基准、应用时钟偏差 ≤5 分钟；current_period_end 早于下限的订阅不取消并告警；失败告警每轮 ≤${RECONCILIATION_ALERT_CAP} 条明细 + 1 条汇总，按 UTC 日去重`,
      },
      run: (c) =>
        runSubscriptionReconciliation(payments(c).db, payments(c).providers, {
          alert: c.alert,
          notify: c.notify,
          onProgress: c.renew,
          now: () => c.now,
        }),
    }),
    cron: BILLING_DAILY_CRON,
    requires: ['billing'],
  },
]

/**
 * 任务结果分三类，失败口径与 runBillingJobs 的「Billing jobs failed」汇总一致：
 * failed 抛错或有失败条目；stopped 本轮没做完、剩余留到下一轮（时间防护跳过整轮、到达每轮上限或时限，
 * 只跳过区间外个别行的不算）；其余为 completed。
 */
export function billingJobOutcome(
  result: (JobResult & WithGuard) | undefined,
): 'completed' | 'stopped' | 'failed' {
  if (!result) return 'failed'
  const failures =
    ('failures' in result ? (result.failures?.length ?? 0) : 0) +
    ('failed' in result ? (result.failed ?? 0) : 0)
  if (failures > 0) return 'failed'
  if ('incomplete' in result && result.incomplete) return 'stopped'
  const guard = result.guard
  if (guard?.capReached || guard?.tripped.some((trip) => trip.reason !== 'rows-out-of-range'))
    return 'stopped'
  return 'completed'
}

/**
 * 结果里的处理量：数字字段原样记，数组只记条数（失败明细等含订阅、空间编号，不进日志）；guard 只记已处理数。
 * 用来核对每项任务这一轮实际处理了多少，例如退款联系邮箱清理的 cleared。
 */
export function billingJobCounts(result: (JobResult & WithGuard) | undefined) {
  const counts: Record<string, number> = {}
  if (!result) return counts
  for (const [key, value] of Object.entries(result)) {
    if (key === 'guard') continue
    if (typeof value === 'number') counts[key] = value
    else if (Array.isArray(value)) counts[key] = value.length
  }
  if (result.guard) counts.guardProcessed = result.guard.processed
  return counts
}

/** 记录每个计费任务的结果、处理量与耗时，便于定位拖慢整轮的任务；异常原样抛出由 runBillingJobs 汇总 */
async function timed(job: string, run: () => Promise<JobResult & WithGuard>) {
  const startedAt = Date.now()
  let result: (JobResult & WithGuard) | undefined
  try {
    result = await run()
    return result
  } finally {
    log.info('billing.job_finished', {
      job,
      outcome: billingJobOutcome(result),
      counts: billingJobCounts(result),
      durationMs: Date.now() - startedAt,
    })
  }
}

/**
 * scheduledAt 是触发器的计划时间：每日任务的日期取它，恢复执行跨过零点也不会占掉第二天。
 * 运行记录在建立支付连接之前写下，支付配置出错时当天同样记为没跑完并告警。
 */
export async function runBillingSchedule(
  cron: string,
  env: BillingEnv,
  features: BillingScheduleFeatures = { billing: true, credits: true },
  scheduledAt: Date = new Date(),
) {
  if (!features.billing && !features.credits) return
  if (![BILLING_HOURLY_CRON, BILLING_RETRY_CRON, BILLING_DAILY_CRON].includes(cron))
    throw new Error('Unknown billing cron')
  const enabled = (trigger: string) =>
    BILLING_JOBS.filter(
      (job) => job.cron === trigger && job.requires.every((feature) => features[feature]),
    )
  if (cron === BILLING_DAILY_CRON) return runDailyJobs(env, features, enabled(cron), scheduledAt)
  // 检查每日任务有没有跑完，与本触发器的任务互不影响：先查，失败留到最后一起报
  let checked: Promise<void> | undefined
  if (cron === BILLING_HOURLY_CRON) {
    checked = checkDailyRuns(
      env.db.business(),
      enabled(BILLING_DAILY_CRON).map((job) => job.id),
      dailyRunAlert(env.eventsQueue),
    )
    await checked.catch(() => log.error('billing.daily_check_failed'))
  }
  const day = utcDay(scheduledAt)
  await runJobs(env, features, enabled(cron), day, (jobs) =>
    runBillingJobs([
      ...(checked ? [['daily_run_check', async () => checked?.then(() => ({}))] as JobEntry] : []),
      ...jobs,
    ]),
  )
}

type JobEntry = [string, () => Promise<JobResult>]
type EnabledJob = (typeof BILLING_JOBS)[number]

async function runDailyJobs(
  env: BillingEnv,
  features: BillingScheduleFeatures,
  enabled: readonly EnabledJob[],
  scheduledAt: Date,
) {
  const day = utcDay(scheduledAt)
  const run = await claimDailyRun(
    env.db.business(),
    day,
    enabled.map((job) => job.id),
  )
  if (!run) {
    log.info('billing.daily_skipped', { day })
    return
  }
  try {
    await runJobs(
      env,
      features,
      enabled,
      day,
      (jobs) =>
        runBillingJobs(
          jobs.map(([id, execute]) => [
            id,
            async () => {
              // 已被接管时这里就抛错，这一项和后面几项都不再执行
              await run.renew()
              let outcome: BillingDailyJobOutcome = 'incomplete'
              try {
                const result = await execute()
                const stopped = 'incomplete' in result && result.incomplete
                if (!stopped) outcome = billingJobOutcome(result)
                return result
              } finally {
                await run.record(id, outcome)
              }
            },
          ]),
        ),
      run.renew,
    )
  } finally {
    await run.finish(dailyRunAlert(env.eventsQueue))
  }
}

async function runJobs(
  env: BillingEnv,
  features: BillingScheduleFeatures,
  enabled: readonly EnabledJob[],
  day: string,
  execute: (jobs: JobEntry[]) => Promise<void>,
  renew: () => Promise<void> = async () => {},
) {
  // 只有积分功能时不初始化支付 Provider；关闭的业务也不访问数据库。
  const billing = features.billing ? createBillingContext(env) : undefined
  const alerts = reconciliationAlerts(env.eventsQueue, day)
  const shared = {
    db: billing?.db ?? env.db.business(),
    billing,
    alert: alerts.alert,
    notify: subscriptionNotices(env.eventsQueue, day),
    renew,
  }
  const jobs = enabled.map(
    (job): JobEntry => [
      job.id,
      // 应用时间在每个任务开始时各取一次：同一触发器内的任务串行，前面任务耗时超过时钟偏差
      // 阈值（5 分钟）时，沿用整轮开头的时间会让后面任务的时间防护误判为时钟偏差。
      () => timed(job.id, () => runBulkJob(job, { ...shared, now: new Date() }, env.eventsQueue)),
    ],
  )
  try {
    await execute(jobs)
  } finally {
    await alerts.flush()
  }
}

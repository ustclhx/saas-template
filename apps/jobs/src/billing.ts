// biome-ignore-all lint/plugin: Cross-workspace system audit markers have no workspace owner.
import {
  COMPENSATION_LIMIT,
  CREDIT_EXPIRATION_CAP,
  type CronFailure,
  clearResolvedRefundContacts,
  createPaymentRuntime,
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
  SUBSCRIPTION_CANCEL_CAP,
} from '@saas/billing'
import { plausibleSite } from '@saas/config'
import { auditLog, type Database, webhookEvent } from '@saas/db'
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
type JobResult = { failures?: readonly unknown[]; failed?: number } | { cleared: number }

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
 * sourceId 只由「对账 + UTC 日 + 序号」组成，当天重跑或重放产生相同的 sourceId，
 * 运维通知消费者按审计标记跳过，因此每天最多 10 条明细与 1 条汇总。
 */
export function reconciliationAlerts(
  eventsQueue: QueueProducer<unknown> | undefined,
  now: Date,
  cap = RECONCILIATION_ALERT_CAP,
) {
  const day = utcDay(now)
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

interface BillingJobContext {
  db: Database
  /** 未启用支付时为空；requires 含 billing 的任务才会运行 */
  billing: BillingContext | undefined
  now: Date
  alert: (failure: CronFailure) => Promise<void>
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
  // 退款联系邮箱清理只访问本地数据库、不调用外部服务，排在每日触发器最前：不被后面可能很慢的
  // 订阅对账（逐条读取支付平台）拖到平台 15 分钟上限而跳过。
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
      id: 'subscription_reconciliation',
      safety: {
        kind: 'external-write',
        cap: SUBSCRIPTION_CANCEL_CAP,
        capUnit: '次外部取消',
        order: '本地 current_period_end 升序，再按 ID',
        timeGuard: `数据库时钟为基准、应用时钟偏差 ≤5 分钟；current_period_end 早于下限的订阅不取消并告警；失败告警每轮 ≤${RECONCILIATION_ALERT_CAP} 条明细 + 1 条汇总，按 UTC 日去重`,
      },
      run: (c) =>
        runSubscriptionReconciliation(payments(c).db, payments(c).providers, {
          alert: c.alert,
          now: () => c.now,
        }),
    }),
    cron: BILLING_DAILY_CRON,
    requires: ['billing'],
  },
  {
    ...defineBulkJob<BillingJobContext, JobResult & WithGuard>({
      id: 'credit_reconciliation',
      safety: {
        kind: 'send',
        cap: RECONCILIATION_ALERT_CAP,
        capUnit: '条明细告警（与 subscription_reconciliation 共用）',
        order: '按空间 ID 对账；告警按失败发生顺序',
        timeGuard: '不按时间处理数据；告警 sourceId 为「对账 + UTC 日 + 序号」，当天重跑不重复发送',
      },
      run: (c) => runCreditReconciliation(c.db, { alert: c.alert }),
    }),
    cron: BILLING_DAILY_CRON,
    requires: ['credits'],
  },
]

/**
 * 任务结果分三类，失败口径与 runBillingJobs 的「Billing jobs failed」汇总一致：
 * failed 抛错或有失败条目；stopped 本轮没做完、剩余留到下一轮（时间防护跳过整轮或到达每轮上限，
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

export async function runBillingSchedule(
  cron: string,
  env: BillingEnv,
  features: BillingScheduleFeatures = { billing: true, credits: true },
) {
  if (!features.billing && !features.credits) return
  if (![BILLING_HOURLY_CRON, BILLING_RETRY_CRON, BILLING_DAILY_CRON].includes(cron))
    throw new Error('Unknown billing cron')
  // 只有积分功能时不初始化支付 Provider；关闭的业务也不访问数据库。
  const billing = features.billing ? createBillingContext(env) : undefined
  const alerts = reconciliationAlerts(env.eventsQueue, new Date())
  const shared = { db: billing?.db ?? env.db.business(), billing, alert: alerts.alert }
  const jobs = BILLING_JOBS.filter(
    (job) => job.cron === cron && job.requires.every((feature) => features[feature]),
  ).map(
    (job) =>
      [
        job.id,
        // 应用时间在每个任务开始时各取一次：同一触发器内的任务串行，前面任务耗时超过时钟偏差
        // 阈值（5 分钟）时，沿用整轮开头的时间会让后面任务的时间防护误判为时钟偏差。
        () => timed(job.id, () => runBulkJob(job, { ...shared, now: new Date() }, env.eventsQueue)),
      ] as [string, () => Promise<JobResult>],
  )
  try {
    return await runBillingJobs(jobs)
  } finally {
    await alerts.flush()
  }
}

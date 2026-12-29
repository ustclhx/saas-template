import {
  type CreditsTransaction,
  expireWorkspaceCredits,
  findCreditDifferences,
  lockWorkspaceCredits,
  reconcileWorkspaceCredits,
} from '@saas/credits'
import {
  auditLog,
  bulkJobFloorSql,
  type CreditHold,
  creditGrant,
  creditHold,
  type Database,
  organization,
  payment,
  plan,
  planPrice,
  probeBulkJob,
  refundRequest,
  signupBonusIpClaim,
  subscription,
} from '@saas/db'
import {
  BULK_JOB_TIME_FLOOR,
  bulkJobOutcome,
  bulkJobSkipped,
  checkBulkJobTime,
  cutoffBefore,
} from '@saas/shared/bulk-job'
import { and, asc, eq, gte, inArray, isNotNull, isNull, lt, lte, min, or, sql } from 'drizzle-orm'
import { type CronOptions, type CronResult, recordFailure } from './cron-failure.ts'
import { type CronScope, workspaceScope } from './cron-scope.ts'
import { grantSubscriptionMonth, lockWorkspaceBilling, subscriptionMonthAnchor } from './events.ts'
import { SIGNUP_BONUS_NETWORK_WINDOW_DAYS } from './signup.ts'

export type { CronFailure, CronOptions, CronResult } from './cron-failure.ts'
export type { CronScope } from './cron-scope.ts'
/** 每轮上限（add-ops-safeguards D2，使用者 2026-11-25 确认）；超出部分留到下一轮 */
export const CREDIT_EXPIRATION_CAP = 200
export const HOLD_SWEEP_CAP = 500
export const REFUND_CONTACT_CLEANUP_CAP = 500
/** 退款联系邮箱的保留期与最小保留期 */
export const REFUND_CONTACT_RETENTION_DAYS = 30
const REFUND_CONTACT_MIN_RETENTION_MS = 86_400_000
/**
 * Expire even fully reserved grants; allocations settle through the credits API later.
 * 每轮最多 200 个空间，按最早到期批次排序；以数据库时钟为基准，到期时间早于下限的批次不处理并告警。
 */
export async function runCreditExpiration(
  db: Database,
  now = new Date(),
  // workspaceIds 见 CronScope：范围外空间的积分不过期
  options: CronOptions & CronScope = {},
): Promise<CronResult> {
  const { dbNow, outOfRange } = await probeBulkJob(
    db,
    sql`select count(*) from ${creditGrant} where ${creditGrant.status}='active' and ${creditGrant.expiresAt}<${bulkJobFloorSql}`,
  )
  const verdict = checkBulkJobTime({ appNow: now, dbNow })
  if (!verdict.ok) return { processed: 0, failures: [], guard: bulkJobSkipped(verdict.reason) }
  const workspaces = await db
    .select({ workspaceId: creditGrant.workspaceId })
    .from(creditGrant)
    .where(
      and(
        eq(creditGrant.status, 'active'),
        gte(creditGrant.expiresAt, BULK_JOB_TIME_FLOOR),
        lte(creditGrant.expiresAt, dbNow),
        workspaceScope(creditGrant.workspaceId, options.workspaceIds),
      ),
    )
    .groupBy(creditGrant.workspaceId)
    .orderBy(asc(min(creditGrant.expiresAt)), asc(creditGrant.workspaceId))
    .limit(options.cap ?? CREDIT_EXPIRATION_CAP)
  const result: CronResult = { processed: 0, failures: [] }
  for (const { workspaceId } of workspaces) {
    try {
      await db.transaction(async (tx) => {
        await lockWorkspaceBilling(tx, workspaceId)
        await expireWorkspaceCredits(db, workspaceId, tx, dbNow, BULK_JOB_TIME_FLOOR)
      })
      result.processed++
    } catch (error) {
      await recordFailure(db, result, options, 'expiration', workspaceId, workspaceId, error)
    }
  }
  result.guard = bulkJobOutcome({
    processed: workspaces.length,
    cap: options.cap ?? CREDIT_EXPIRATION_CAP,
    outOfRange,
  })
  return result
}

/**
 * Historical payment periods and prices determine month 0..11, including inactive prices.
 * Late months retain retrospective expiry and expire in the same transaction: no
 * spendable resurrection. Only source claims persist; no in-memory execution history.
 */
export async function runAnnualGrants(
  db: Database,
  now = new Date(),
  // workspaceIds 见 CronScope：范围外空间的年付不发放、不过期
  options: CronOptions & CronScope & { subscriptionCreditGraceHours?: number } = {},
): Promise<CronResult> {
  const workspaces = await db
    .selectDistinct({ workspaceId: payment.workspaceId })
    .from(payment)
    .innerJoin(planPrice, eq(planPrice.id, payment.planPriceId))
    .where(
      and(
        // 部分退款的年付继续按未退款份额发放后续月份；全额退款与争议停止发放。
        inArray(payment.status, ['succeeded', 'partially_refunded']),
        lt(payment.refundedAmount, payment.amount),
        inArray(payment.kind, ['initial', 'renewal']),
        eq(planPrice.interval, 'year'),
        lte(payment.periodStart, now),
        workspaceScope(payment.workspaceId, options.workspaceIds),
      ),
    )
  const result: CronResult = { processed: 0, failures: [] }
  for (const { workspaceId } of workspaces) {
    try {
      const count = await db.transaction(async (tx) => {
        await lockWorkspaceBilling(tx, workspaceId)
        const rows = await tx
          .select({ paid: payment, price: planPrice, selectedPlan: plan })
          .from(payment)
          .innerJoin(planPrice, eq(planPrice.id, payment.planPriceId))
          .innerJoin(plan, eq(plan.id, planPrice.planId))
          .innerJoin(subscription, eq(subscription.id, payment.subscriptionId))
          .innerJoin(organization, eq(organization.id, payment.workspaceId))
          .where(
            and(
              eq(payment.workspaceId, workspaceId),
              eq(subscription.workspaceId, workspaceId),
              isNull(organization.deletedAt),
              inArray(payment.status, ['succeeded', 'partially_refunded']),
              lt(payment.refundedAmount, payment.amount),
              inArray(payment.kind, ['initial', 'renewal']),
              eq(planPrice.interval, 'year'),
              or(
                inArray(subscription.status, ['active', 'trialing']),
                and(
                  eq(subscription.status, 'canceled'),
                  eq(subscription.cancelAtPeriodEnd, true),
                  lt(sql`${now.toISOString()}::timestamptz`, subscription.currentPeriodEnd),
                ),
              ),
            ),
          )
        let granted = 0
        for (const { paid, price, selectedPlan } of rows) {
          if (!paid.periodStart || !paid.periodEnd) throw new Error('Missing annual paid period')
          for (let month = 0; month < 12; month++) {
            const start = subscriptionMonthAnchor(paid.periodStart, month)
            if (start > now || start >= paid.periodEnd) break
            // Source identity is global, including revoked/expired grants and other workspaces.
            const [claimed] = await tx
              .select({ id: creditGrant.id })
              .from(creditGrant)
              .where(
                and(
                  eq(creditGrant.source, 'subscription'),
                  eq(creditGrant.sourceRef, `${paid.id}:${month}`),
                ),
              )
            if (claimed) continue
            const created = await grantSubscriptionMonth(
              tx,
              paid,
              price,
              selectedPlan,
              month,
              now,
              options.subscriptionCreditGraceHours ?? 24,
            )
            if (created) granted++
          }
        }
        await expireWorkspaceCredits(db, workspaceId, tx, now)
        return granted
      })
      result.processed += count
    } catch (error) {
      await recordFailure(db, result, options, 'annual_grants', workspaceId, workspaceId, error)
    }
  }
  return result
}

export type HoldSweepHandler = (context: {
  db: Database
  /** DB-only handler: pass this transaction to credits.capture/release; no network I/O. */
  tx: CreditsTransaction
  hold: CreditHold
  now: Date
}) => Promise<void>
// Module-startup business handlers only; the finite refType set bounds this registry.
const holdSweepers = new Map<CreditHold['refType'], HoldSweepHandler>()
export function registerHoldSweeper(refType: CreditHold['refType'], handler: HoldSweepHandler) {
  if (holdSweepers.has(refType)) throw new Error(`Hold sweeper already registered: ${refType}`)
  holdSweepers.set(refType, handler)
  return () => {
    if (holdSweepers.get(refType) === handler) holdSweepers.delete(refType)
  }
}

/**
 * DB-only business handlers own settlement; no AI-specific policies are installed here.
 * 每轮最多 500 条，按 expires_at 升序；以数据库时钟为基准，到期时间早于下限的预扣不结算并告警。
 */
export async function runHoldSweep(
  db: Database,
  now = new Date(),
  options: CronOptions & {
    /**
     * 仅供测试：把候选预扣收窄到给定空间。并行运行的测试文件共用一个库，不限范围时会结算别的
     * 用例的到期预扣，或让本用例的预扣被更早到期的遗留预扣挤出本轮上限。生产调用（jobs 的 cron）
     * 不传，此时候选查询与未加此选项前逐字相同；区间外探测、时钟检查、上限与报告仍按全库计算。
     * 传入时只会少选、不会多释放：只有范围内空间的预扣会交给结算处理器。
     * 测试中的调用必须传入（scripts/check-cleanup-scope.mjs 检查）。
     */
    workspaceIds?: readonly string[]
  } = {},
): Promise<CronResult> {
  const { dbNow, outOfRange } = await probeBulkJob(
    db,
    sql`select count(*) from ${creditHold} where ${creditHold.status}='held' and ${creditHold.expiresAt}<${bulkJobFloorSql}`,
  )
  const verdict = checkBulkJobTime({ appNow: now, dbNow })
  if (!verdict.ok) return { processed: 0, failures: [], guard: bulkJobSkipped(verdict.reason) }
  const inRange = and(
    gte(creditHold.expiresAt, BULK_JOB_TIME_FLOOR),
    lte(creditHold.expiresAt, dbNow),
  )
  // drizzle 的 and() 忽略 undefined：不传 workspaceIds 时候选查询文本与参数不变
  const { workspaceIds } = options
  const scope = workspaceIds
    ? workspaceIds.length
      ? inArray(creditHold.workspaceId, [...workspaceIds])
      : sql`false`
    : undefined
  const holds = await db
    .select()
    .from(creditHold)
    .where(and(eq(creditHold.status, 'held'), inRange, scope))
    .orderBy(asc(creditHold.expiresAt), asc(creditHold.id))
    .limit(options.cap ?? HOLD_SWEEP_CAP)
  const result: CronResult = { processed: 0, failures: [] }
  for (const candidate of holds) {
    try {
      const handled = await db.transaction(async (tx) => {
        await lockWorkspaceBilling(tx, candidate.workspaceId)
        await lockWorkspaceCredits(tx, candidate.workspaceId)
        const [active] = await tx
          .select()
          .from(creditHold)
          .where(
            and(
              eq(creditHold.id, candidate.id),
              eq(creditHold.workspaceId, candidate.workspaceId),
              eq(creditHold.status, 'held'),
              inRange,
            ),
          )
        if (!active) return false
        const handler = holdSweepers.get(active.refType)
        if (!handler) throw new Error(`No hold sweeper registered: ${active.refType}`)
        await handler({ db, tx, hold: active, now: dbNow })
        return true
      })
      if (handled) result.processed++
    } catch (error) {
      await recordFailure(
        db,
        result,
        options,
        'hold_sweep',
        candidate.workspaceId,
        candidate.id,
        error,
      )
    }
  }
  result.guard = bulkJobOutcome({
    processed: holds.length,
    cap: options.cap ?? HOLD_SWEEP_CAP,
    outOfRange,
  })
  return result
}

/** 每轮最多加锁复核的差异空间；超出的直接按差异计入并写审计 */
export const CREDIT_RECHECK_CAP = 50
const AUDIT_BATCH = 500

/**
 * 一次查完全部空间，有差异的再加锁复核，仍有差异才记失败。只告警，不改账。
 * 复核挡住的是查询之后已经消失的差异；超过上限的不复核，也不漏报。
 */
export async function runCreditReconciliation(
  db: Database,
  // workspaceIds 见 CronScope：范围外空间不对账、不告警
  options: CronOptions & CronScope = {},
): Promise<CronResult> {
  const job = 'credit_reconciliation'
  const message = (difference: number) => `Credit invariant difference: ${difference}`
  const { total, differences } = await findCreditDifferences(
    db,
    options.workspaceIds ? { workspaceIds: options.workspaceIds } : {},
  )
  const result: CronResult = { processed: 0, failures: [] }
  const cap = options.cap ?? CREDIT_RECHECK_CAP
  for (const { workspaceId } of differences.slice(0, cap)) {
    try {
      const snapshot = await db.transaction(async (tx) => {
        await lockWorkspaceBilling(tx, workspaceId)
        return reconcileWorkspaceCredits(db, workspaceId, tx)
      })
      if (!snapshot.consistent) throw new Error(message(snapshot.difference))
    } catch (error) {
      await recordFailure(db, result, options, job, workspaceId, workspaceId, error)
    }
  }
  const unchecked = differences.slice(cap).map(({ workspaceId, difference }) => ({
    job,
    workspaceId,
    targetId: workspaceId,
    error: message(difference),
  }))
  for (let i = 0; i < unchecked.length; i += AUDIT_BATCH)
    await db.insert(auditLog).values(
      unchecked.slice(i, i + AUDIT_BATCH).map(({ workspaceId, error }) => ({
        workspaceId,
        action: `billing.cron.${job}.failed`,
        targetId: workspaceId,
        meta: { error },
      })),
    )
  for (const failure of unchecked) {
    result.failures.push(failure)
    await options.alert?.(failure)
  }
  result.processed = total - result.failures.length
  return result
}

/**
 * Approval is not resolution: refunded uses updatedAt (completion), rejected uses review time.
 * 每轮最多 500 条，按完成时间升序；截止时间以数据库时钟为准，完成时间早于下限的行不清空并告警。
 */
export async function clearResolvedRefundContacts(
  db: Database,
  now = new Date(),
  {
    retentionDays = REFUND_CONTACT_RETENTION_DAYS,
    cap = REFUND_CONTACT_CLEANUP_CAP,
    // 见 CronScope：范围外空间的联系方式不清理
    workspaceIds,
  }: { retentionDays?: number; cap?: number } & CronScope = {},
) {
  const resolvedAt = sql`case when ${refundRequest.status}='rejected'
    then coalesce(${refundRequest.reviewedAt}, ${refundRequest.updatedAt}) else ${refundRequest.updatedAt} end`
  const resolved = and(
    isNotNull(refundRequest.contactEmail),
    inArray(refundRequest.status, ['rejected', 'refunded']),
  )
  const { dbNow, outOfRange } = await probeBulkJob(
    db,
    sql`select count(*) from ${refundRequest} where ${resolved} and ${resolvedAt}<${bulkJobFloorSql}`,
  )
  const cutoff = cutoffBefore(dbNow, retentionDays * 86_400_000)
  const verdict = checkBulkJobTime({
    appNow: now,
    dbNow,
    cutoffs: [{ at: cutoff, minRetentionMs: REFUND_CONTACT_MIN_RETENTION_MS }],
  })
  if (!verdict.ok) return { cleared: 0, guard: bulkJobSkipped(verdict.reason) }
  const candidates = db
    .select({ id: refundRequest.id })
    .from(refundRequest)
    .where(
      and(
        resolved,
        sql`${resolvedAt} >= ${bulkJobFloorSql}`,
        sql`${resolvedAt} < ${cutoff.toISOString()}::timestamptz`,
        workspaceScope(refundRequest.workspaceId, workspaceIds),
      ),
    )
    .orderBy(asc(resolvedAt), asc(refundRequest.id))
    .limit(cap)
  const cleared = await db
    .update(refundRequest)
    .set({ contactEmail: null })
    .where(and(inArray(refundRequest.id, candidates), isNotNull(refundRequest.contactEmail)))
    .returning({ id: refundRequest.id })
  return {
    cleared: cleared.length,
    guard: bulkJobOutcome({
      processed: cleared.length,
      cap,
      outOfRange,
    }),
  }
}

/** 同网络计数窗口 30 天，多留 5 天；最小保留期不得短于窗口，否则名额会提前释放 */
export const SIGNUP_BONUS_IP_CLAIM_RETENTION_DAYS = 35
export const SIGNUP_BONUS_IP_CLAIM_CLEANUP_CAP = 1000

/** 删除过了保留期的注册赠送网段摘要，按发放时间最早优先；截止以数据库时钟为准 */
export async function cleanupSignupBonusIpClaims(
  db: Database,
  now = new Date(),
  {
    retentionDays = SIGNUP_BONUS_IP_CLAIM_RETENTION_DAYS,
    cap = SIGNUP_BONUS_IP_CLAIM_CLEANUP_CAP,
    // 仅供测试收窄范围，空数组什么也不选（scripts/check-cleanup-scope.mjs）
    userIds,
  }: { retentionDays?: number; cap?: number; userIds?: readonly string[] } = {},
) {
  const { dbNow, outOfRange } = await probeBulkJob(
    db,
    sql`select count(*) from ${signupBonusIpClaim} where ${signupBonusIpClaim.createdAt}<${bulkJobFloorSql}`,
  )
  const cutoff = cutoffBefore(dbNow, retentionDays * 86_400_000)
  const verdict = checkBulkJobTime({
    appNow: now,
    dbNow,
    cutoffs: [{ at: cutoff, minRetentionMs: SIGNUP_BONUS_NETWORK_WINDOW_DAYS * 86_400_000 }],
  })
  if (!verdict.ok) return { cleared: 0, guard: bulkJobSkipped(verdict.reason) }
  const candidates = db
    .select({ userId: signupBonusIpClaim.userId })
    .from(signupBonusIpClaim)
    .where(
      and(
        sql`${signupBonusIpClaim.createdAt} >= ${bulkJobFloorSql}`,
        sql`${signupBonusIpClaim.createdAt} < ${cutoff.toISOString()}::timestamptz`,
        workspaceScope(signupBonusIpClaim.userId, userIds),
      ),
    )
    .orderBy(asc(signupBonusIpClaim.createdAt), asc(signupBonusIpClaim.userId))
    .limit(cap)
  const cleared = await db
    .delete(signupBonusIpClaim)
    .where(inArray(signupBonusIpClaim.userId, candidates))
    .returning({ userId: signupBonusIpClaim.userId })
  return {
    cleared: cleared.length,
    guard: bulkJobOutcome({ processed: cleared.length, cap, outOfRange }),
  }
}

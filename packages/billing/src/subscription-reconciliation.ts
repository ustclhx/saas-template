import {
  auditLog,
  bulkJobFloorSql,
  type Database,
  populationCtes,
  probeBulkJob,
  setting,
  subscription,
} from '@saas/db'
import type { PaymentProviderId } from '@saas/db/schema'
import { BULK_JOB_TIME_FLOOR, bulkJobOutcome, checkBulkJobTime } from '@saas/shared/bulk-job'
import { type AnyColumn, and, asc, eq, gt, gte, inArray, isNull, lte, or, sql } from 'drizzle-orm'
import { type CronOptions, type CronResult, recordFailure } from './cron-failure.ts'
import { type CronScope, workspaceScope } from './cron-scope.ts'
import { applyBillingEvent, type BillingProviders, prepareBillingEvents } from './events.ts'
import type { NormalizedEvent, ProviderCallOptions, SubscriptionSnapshot } from './provider.ts'
import {
  isRequestNotExecuted,
  isSubscriptionMissing,
  markRequestNotExecuted,
} from './request-outcome.ts'

const JOB = 'subscription_reconciliation'
/** 每轮最多发送的到期取消（add-ops-safeguards D2，使用者 2026-11-25 确认）；超出部分留到下一轮 */
export const SUBSCRIPTION_CANCEL_CAP = 50
/** 整段时限与单次远端调用时限（bound-daily-billing-jobs 决策 3）；平台单次定时触发最长 15 分钟 */
export const SUBSCRIPTION_RECONCILIATION_BUDGET_MS = 8 * 60_000
export const SUBSCRIPTION_CALL_TIMEOUT_MS = 20_000
/** 剩余时间不足时不再发起调用 */
const MIN_CALL_MS = 1_000
/** 认领取消后过多久仍未终止才请人核对：同一天重跑时平台状态可能还没更新 */
const CANCEL_CONFIRM_AFTER_MS = 3_600_000
const SAVE_INTERVAL_MS = 30_000
/** 大面积查不到：真实用户至少这么多条，且本轮一半以上查不到 */
const MISMATCH_MIN_REAL = 5
/**
 * 续跑位置的保留键，做法同 jobs.lastCronAt：不属于后台可改的运行时设置，不进 `SettingValues`。
 */
export const SUBSCRIPTION_RECONCILIATION_STATE_KEY = 'jobs.subscriptionReconciliation'

/** 需要人处理的情况；subscriptionId 是本地编号。详情最多逐条报几条由调用方决定 */
export type SubscriptionNotice =
  /** 真实用户的订阅在支付平台查不到，每轮报一次全部 */
  | { kind: 'missing'; subscriptions: readonly NoticeTarget[] }
  /** 某平台大面积查不到，代替该平台的 missing */
  | { kind: 'provider_mismatch'; provider: PaymentProviderId; count: number }
  /** 测试与管理员账号查不到的总数变了（含归零） */
  | { kind: 'test_missing'; count: number }
  /** 发过取消、平台上仍未终止，请人到支付平台后台核对 */
  | { kind: 'cancel_unconfirmed'; subscriptions: readonly NoticeTarget[] }
export interface NoticeTarget {
  subscriptionId: string
  workspaceId: string
}

export interface SubscriptionReconciliationOptions extends CronOptions, CronScope {
  now?: () => Date
  /** 返回是否已成功交给告警队列；没成功的数量变化不记下，下一圈再报 */
  notify?: (notice: SubscriptionNotice) => Promise<boolean>
  /** 续租：约每 30 秒、每次认领取消之前、每次保存位置之前；抛错即停止整轮，不再发请求也不再保存 */
  onProgress?: () => Promise<void>
  /** 仅供测试：时限、单调时钟，以及避免并行测试互相覆盖续跑位置的键 */
  timing?: { budgetMs?: number; callTimeoutMs?: number; monotonic?: () => number }
  stateKey?: string
}

interface State {
  /** 第二段上次处理到的订阅编号；空表示从头开始 */
  afterId: string | null
  /** 到期取消里上次超时或明确没执行的，排在其他待取消之后；次序就是最近一次失败的先后 */
  deferred: string[]
  /** 已报过的测试账号查不到的数量 */
  testMissing: number
}

class BudgetExhausted extends Error {
  constructor() {
    super('Subscription reconciliation ran out of time')
  }
}
/** 本轮已被接管或续租失败：整轮立刻停下，不能当成某一条的失败 */
class RoundLost extends Error {}
class RemoteCallTimeout extends Error {
  constructor(ms: number, cause: unknown) {
    super(`Payment provider did not respond within ${ms} ms`, { cause })
  }
}

async function readState(db: Database, key: string): Promise<State> {
  const [row] = await db.select({ value: setting.value }).from(setting).where(eq(setting.key, key))
  const value = (row?.value ?? {}) as Partial<Record<keyof State, unknown>>
  return {
    afterId: typeof value.afterId === 'string' ? value.afterId : null,
    deferred: Array.isArray(value.deferred)
      ? value.deferred.filter((id): id is string => typeof id === 'string')
      : [],
    testMissing: typeof value.testMissing === 'number' ? value.testMissing : 0,
  }
}

const terminal = (snapshot: SubscriptionSnapshot) =>
  snapshot.status === 'canceled' || snapshot.status === 'expired'

/**
 * 每日从支付平台读订阅的最新状态并同步本地，处理 PayPal 的到期取消（bound-daily-billing-jobs）。
 * 顺序：先是到期取消相关的，最早到期的在前；再按编号从上次停下的位置往后同步其余的，到末尾绕回。
 * 远端调用都在事务外，共用一个 8 分钟时限，单次最长 20 秒；规范化不会凭空造出付款。
 * 时钟偏差超过 5 分钟时本轮只同步不取消；到期时间早于下限的订阅不取消并告警。
 */
export async function runSubscriptionReconciliation(
  db: Database,
  providers: BillingProviders,
  // workspaceIds 见 CronScope：范围外的订阅不读取远端、不同步、不取消
  options: SubscriptionReconciliationOptions = {},
): Promise<CronResult> {
  const clock = options.now ?? (() => new Date())
  const monotonic = options.timing?.monotonic ?? (() => performance.now())
  const callTimeout = options.timing?.callTimeoutMs ?? SUBSCRIPTION_CALL_TIMEOUT_MS
  const deadline = monotonic() + (options.timing?.budgetMs ?? SUBSCRIPTION_RECONCILIATION_BUDGET_MS)
  const cap = options.cap ?? SUBSCRIPTION_CANCEL_CAP
  const stateKey = options.stateKey ?? SUBSCRIPTION_RECONCILIATION_STATE_KEY

  const { dbNow, outOfRange } = await probeBulkJob(
    db,
    sql`select count(*) from ${subscription} where ${and(
      eq(subscription.provider, 'paypal'),
      eq(subscription.cancelAtPeriodEnd, true),
    )} and ${subscription.currentPeriodEnd}<${bulkJobFloorSql}`,
  )
  const verdict = checkBulkJobTime({ appNow: clock(), dbNow })
  const rows = await db
    .select({
      id: subscription.id,
      workspaceId: subscription.workspaceId,
      provider: subscription.provider,
      status: subscription.status,
      cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
      currentPeriodStart: subscription.currentPeriodStart,
      currentPeriodEnd: subscription.currentPeriodEnd,
      reconcileCancelRequestedAt: subscription.reconcileCancelRequestedAt,
      remoteMissingAt: subscription.remoteMissingAt,
    })
    .from(subscription)
    .where(
      and(
        or(
          inArray(subscription.status, ['active', 'trialing', 'past_due', 'paused']),
          and(
            eq(subscription.status, 'canceled'),
            eq(subscription.cancelAtPeriodEnd, true),
            // 本地与最近一次平台快照都已终止的不会再变，不每天重读：它们到期最早、只增不减，
            // 会占满时限，让新的到期取消永远轮不到
            sql`coalesce(${subscription.raw}->>'status', '') not in ('canceled', 'incomplete_expired', 'CANCELLED', 'EXPIRED')`,
          ),
        ),
        workspaceScope(subscription.workspaceId, options.workspaceIds),
      ),
    )
    .orderBy(sql`${subscription.currentPeriodEnd} asc nulls last`, asc(subscription.id))
  type Row = (typeof rows)[number]

  const result: CronResult = { processed: 0, failures: [] }
  const state = await readState(db, stateKey)
  // 口径与统计一致：代表所有者是测试账号或管理员的空间不算真实用户
  const excluded = new Set(
    (
      await db.$client<{ id: string }[]>`
        with ${populationCtes(db.$client)} select id from x_workspaces`
    ).map((row) => row.id),
  )
  const missing = new Map(
    rows.filter((row) => row.remoteMissingAt).map((row) => [row.id, row.remoteMissingAt as Date]),
  )
  /** 本轮平台明确回答的条数；realMissing 是其中真实用户查不到的 */
  const answered = new Map<
    PaymentProviderId,
    { found: number; missing: number; realMissing: number }
  >()
  const unconfirmed: NoticeTarget[] = []
  /** 该取消但本轮名额已用完的 */
  const skipped = new Set<string>()
  let cancels = 0
  let capReached = false
  /** 取消结果不明，又因整段时限没能回读：这一轮没做完 */
  let unverified = false

  const renew = async () => {
    try {
      await options.onProgress?.()
    } catch (cause) {
      throw new RoundLost('Round was taken over', { cause })
    }
  }
  const timeLeft = () => deadline - monotonic()
  const requireTime = () => {
    if (timeLeft() < MIN_CALL_MS) throw markRequestNotExecuted(new BudgetExhausted())
  }
  /** 每次远端调用都重算时限；到点中止底层请求，不在外面套等待 */
  async function callRemote<T>(run: (call: ProviderCallOptions) => Promise<T>): Promise<T> {
    requireTime()
    const limit = Math.min(callTimeout, timeLeft())
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), limit)
    try {
      return await run({ signal: controller.signal })
    } catch (cause) {
      if (!controller.signal.aborted) throw cause
      // 因整段剩余时间不足才缩短时限的，不算这一条超时，下一轮给足时间再试
      const error =
        limit < callTimeout ? new BudgetExhausted() : new RemoteCallTimeout(callTimeout, cause)
      throw isRequestNotExecuted(cause) ? markRequestNotExecuted(error) : error
    } finally {
      clearTimeout(timer)
    }
  }

  const due = (row: Pick<Row, 'provider' | 'cancelAtPeriodEnd' | 'currentPeriodEnd'>) =>
    row.provider === 'paypal' &&
    row.cancelAtPeriodEnd &&
    row.currentPeriodEnd !== null &&
    row.currentPeriodEnd.getTime() >= BULK_JOB_TIME_FLOOR.getTime() &&
    row.currentPeriodEnd <= dbNow
  /**
   * 发过取消、且仍然有效。只有认领之后又开始了新账期才失效（用户重新取消时由 cancelSubscription 清空）。
   * 不看结束时间：平台同步会把它改早或改晚而账期没变，按它比会把同一个取消再发一次。
   */
  const claimed = (
    row: Pick<
      Row,
      'provider' | 'cancelAtPeriodEnd' | 'currentPeriodStart' | 'reconcileCancelRequestedAt'
    >,
  ) =>
    row.provider === 'paypal' &&
    row.cancelAtPeriodEnd &&
    row.reconcileCancelRequestedAt !== null &&
    !(row.currentPeriodStart && row.currentPeriodStart > row.reconcileCancelRequestedAt)

  /** 先落库再发取消：提交成功的这一轮才能发。条件在库里再核对一次，两轮并发时只有一轮得到行 */
  const claimCancel = async (
    id: string,
    read: Pick<Row, 'currentPeriodStart' | 'currentPeriodEnd'>,
  ) => {
    // 读取之后付款通知写入了新账期的，手上的判断已过时，认领不到
    const unchanged = (column: AnyColumn, value: Date | null) =>
      sql`date_trunc('milliseconds', ${column}) is not distinct from ${value?.toISOString() ?? null}::timestamptz`
    const [row] = await db
      .update(subscription)
      // 数据库时钟截到毫秒，释放时能按原值比对
      .set({ reconcileCancelRequestedAt: sql`date_trunc('milliseconds', now())` })
      .where(
        and(
          eq(subscription.id, id),
          eq(subscription.provider, 'paypal'),
          eq(subscription.cancelAtPeriodEnd, true),
          inArray(subscription.status, ['active', 'trialing', 'past_due', 'paused', 'canceled']),
          gte(subscription.currentPeriodEnd, BULK_JOB_TIME_FLOOR),
          lte(subscription.currentPeriodEnd, sql`now()`),
          unchanged(subscription.currentPeriodStart, read.currentPeriodStart),
          unchanged(subscription.currentPeriodEnd, read.currentPeriodEnd),
          or(
            isNull(subscription.reconcileCancelRequestedAt),
            gt(subscription.currentPeriodStart, subscription.reconcileCancelRequestedAt),
          ),
        ),
      )
      .returning({ claimedAt: subscription.reconcileCancelRequestedAt })
    return row?.claimedAt ?? null
  }

  const markMissing = async (row: Row) => {
    const real = !excluded.has(row.workspaceId)
    const first = !missing.has(row.id)
    if (first) {
      const at = clock()
      await db.update(subscription).set({ remoteMissingAt: at }).where(eq(subscription.id, row.id))
      missing.set(row.id, at)
    }
    const message = 'Subscription does not exist at the payment provider'
    // 真实用户每轮都算失败，告警由本轮结尾统一发；测试账号只在首次写审计，按总数变化告警
    if (real) await recordFailure(db, result, {}, JOB, row.workspaceId, row.id, message)
    else if (first)
      await db.insert(auditLog).values({
        workspaceId: row.workspaceId,
        action: `billing.cron.${JOB}.remote_missing`,
        targetId: row.id,
      })
  }

  async function reconcile(row: Row) {
    const provider = providers[row.provider]
    if (!provider || provider.id !== row.provider)
      throw new Error('Missing or wrong billing provider')
    const [current] = await db.select().from(subscription).where(eq(subscription.id, row.id))
    if (!current) return
    const read = async () => {
      const remote = await callRemote((call) =>
        provider.getSubscription(current.providerSubscriptionId, call),
      )
      if (remote.providerSubscriptionId !== current.providerSubscriptionId)
        throw new Error('Remote billing object mismatch')
      return remote
    }
    const answer = (kind: 'found' | 'missing') => {
      const counts = answered.get(row.provider) ?? { found: 0, missing: 0, realMissing: 0 }
      counts[kind]++
      if (kind === 'missing' && !excluded.has(row.workspaceId)) counts.realMissing++
      answered.set(row.provider, counts)
    }
    let snapshot: SubscriptionSnapshot
    try {
      snapshot = await read()
    } catch (error) {
      if (!isSubscriptionMissing(error)) throw error
      answer('missing')
      await markMissing(row)
      return
    }
    answer('found')
    if (current.remoteMissingAt) {
      await db
        .update(subscription)
        .set({ remoteMissingAt: null })
        .where(eq(subscription.id, row.id))
      missing.delete(row.id)
    }
    let stillOpen = false
    // 平台已收款并开始新账期，本地还没收到通知：只同步。不能只看结束时间在将来：暂停中的订阅，
    // 下次扣款日可能自己往后走而没有收款，只看它会让到期取消永远发不出去
    const knownStart = current.currentPeriodStart ?? current.currentPeriodEnd
    const renewed =
      knownStart !== null &&
      snapshot.currentPeriodStart !== null &&
      snapshot.currentPeriodStart > knownStart &&
      snapshot.currentPeriodEnd !== null &&
      snapshot.currentPeriodEnd > dbNow
    // PayPal 终止后本地仍保留 cancelAtPeriodEnd=true；先读远端状态，已终止时不再取消
    if (verdict.ok && !terminal(snapshot) && (claimed(current) || due(current))) {
      if (claimed(current)) {
        // 已经发过取消，平台可能收到了也可能没有：只读核查，绝不自动再发
        const age = dbNow.getTime() - (current.reconcileCancelRequestedAt as Date).getTime()
        stillOpen = age >= CANCEL_CONFIRM_AFTER_MS
      } else if (!renewed && cancels >= cap) {
        // 超出上限的取消留到下一轮；本轮仍按远端快照同步本地状态
        capReached = true
        skipped.add(row.id)
      } else if (!renewed) {
        await renew()
        requireTime()
        const claimedAt = await claimCancel(row.id, current)
        // 另一轮已经认领，或用户刚恢复订阅：手上的快照可能已过时，整条留给对方或下一轮
        if (!claimedAt) return
        cancels++
        try {
          await callRemote((call) =>
            provider.cancelSubscription(current.providerSubscriptionId, {
              atPeriodEnd: false,
              ...call,
            }),
          )
        } catch (error) {
          if (isRequestNotExecuted(error)) {
            // 确定没有执行：清掉自己的认领，下一轮按正常顺序重试
            await db
              .update(subscription)
              .set({ reconcileCancelRequestedAt: null })
              .where(
                and(
                  eq(subscription.id, row.id),
                  eq(subscription.reconcileCancelRequestedAt, claimedAt),
                ),
              )
            throw error
          }
          // 结果不明：保留认领。时间够就回读一次，平台已终止就照常同步，否则记失败
          const after = await read().catch((cause: unknown) => {
            if (cause instanceof BudgetExhausted) unverified = true
            return null
          })
          if (!after || !terminal(after))
            throw new Error(
              `Cancellation result is unknown and will not be resent: ${error instanceof Error ? error.message : 'request failed'}`,
              { cause: error },
            )
          snapshot = after
        }
        if (!terminal(snapshot)) snapshot = await read()
      }
    }
    const now = clock()
    const event: NormalizedEvent = {
      provider: current.provider,
      type: 'subscription.updated',
      subscription: { ...snapshot, metadata: null },
      occurredAt: now,
      raw: snapshot.raw,
    }
    const prepared = await prepareBillingEvents([event], db, providers)
    await db.transaction((tx) => applyBillingEvent(tx, event, prepared, { now: () => now }))
    if (stillOpen) {
      unconfirmed.push({ subscriptionId: row.id, workspaceId: row.workspaceId })
      await recordFailure(
        db,
        result,
        {},
        JOB,
        row.workspaceId,
        row.id,
        'Cancellation was requested earlier but the subscription is still open at the provider',
      )
      return
    }
    result.processed++
  }

  const saveState = async () => {
    await renew()
    await db
      .insert(setting)
      .values({ key: stateKey, value: { ...state } })
      .onConflictDoUpdate({
        target: setting.key,
        set: { value: sql`excluded.value`, updatedAt: sql`now()` },
      })
  }
  let savedAt = monotonic()
  const progress = async () => {
    if (monotonic() - savedAt < SAVE_INTERVAL_MS) return
    await saveState()
    savedAt = monotonic()
  }

  // 第一段：到期取消相关。没失败过的最早到期在前；再只读核查已认领待确认的；上次超时或没执行成的最后，
  // 按最近一次失败的先后轮流，刚又失败的排到队尾，其余的迟早轮得到
  const unclaimed = verdict.ok ? rows.filter((row) => due(row) && !claimed(row)) : []
  const first = [
    ...unclaimed.filter((row) => !state.deferred.includes(row.id)),
    ...(verdict.ok ? rows.filter(claimed) : []),
    ...state.deferred.flatMap((id) => unclaimed.find((row) => row.id === id) ?? []),
  ]
  // 第二段：其余的按编号从上次停下的位置往后，到末尾再从头绕回
  const inFirst = new Set(first.map((row) => row.id))
  const rest = rows.filter((row) => !inFirst.has(row.id)).sort((a, b) => (a.id < b.id ? -1 : 1))
  const { afterId } = state
  const ahead = afterId ? rest.filter((row) => row.id > afterId) : rest
  const wrapped = afterId ? rest.filter((row) => row.id <= afterId) : []

  let done = 0
  /** 处理一段；返回 false 表示时限用完，停在当前这条之前 */
  const walk = async (batch: readonly Row[], after: (row: Row, retryLater: boolean) => void) => {
    for (const row of batch) {
      let retryLater = false
      try {
        requireTime()
        await reconcile(row)
      } catch (error) {
        if (error instanceof BudgetExhausted) return false
        if (error instanceof RoundLost) throw error.cause
        retryLater = error instanceof RemoteCallTimeout || isRequestNotExecuted(error)
        await recordFailure(db, result, options, JOB, row.workspaceId, row.id, error)
      }
      done++
      after(row, retryLater)
      await progress()
    }
    return true
  }
  // 不再需要取消的从名单里去掉；时钟偏差时没有第一段，名单原样留着
  const pending = new Set(unclaimed.map((row) => row.id))
  if (verdict.ok) state.deferred = state.deferred.filter((id) => pending.has(id))
  const trackDeferred = (row: Row, retryLater: boolean) => {
    // 名额用完没轮到的不算失败，留在原来的位置
    if (skipped.has(row.id)) return
    state.deferred = state.deferred.filter((id) => id !== row.id)
    if (retryLater && pending.has(row.id)) state.deferred.push(row.id)
  }
  const advance = (row: Row) => {
    state.afterId = row.id
  }
  let finished = await walk(first, trackDeferred)
  let circled = false
  if (finished) {
    finished = await walk(ahead, advance)
    if (finished) {
      circled = true
      state.afterId = null
      finished = await walk(wrapped, advance)
      if (finished) state.afterId = null
    }
  }
  if (!finished || unverified) {
    result.incomplete = true
    result.remaining = rows.length - done
  }

  await reportMissing()
  if (unconfirmed.length)
    await options.notify?.({ kind: 'cancel_unconfirmed', subscriptions: unconfirmed })
  await saveState()
  result.guard = bulkJobOutcome({
    processed: cancels,
    cap,
    capReached,
    tripped: verdict.ok ? [] : [{ reason: verdict.reason }],
    outOfRange,
  })
  return result

  async function reportMissing() {
    const gone = rows
      .filter((row) => missing.has(row.id))
      .sort(
        (a, b) =>
          (missing.get(a.id) as Date).getTime() - (missing.get(b.id) as Date).getTime() ||
          (a.id < b.id ? -1 : 1),
      )
    const real = gone.filter((row) => !excluded.has(row.workspaceId))
    // 条数、比例和总数都只按本轮的明确回答算，以前留下的标记不算；
    // 密钥或账户配错时两类账号会一起查不到，比例按该平台全部订阅算
    const mismatched = new Set(
      [...answered]
        .filter(
          ([, counts]) => counts.realMissing >= MISMATCH_MIN_REAL && counts.missing >= counts.found,
        )
        .map(([provider]) => provider),
    )
    for (const provider of mismatched)
      await options.notify?.({
        kind: 'provider_mismatch',
        provider,
        count: answered.get(provider)?.missing ?? 0,
      })
    const listed = real.filter((row) => !mismatched.has(row.provider))
    if (listed.length)
      await options.notify?.({
        kind: 'missing',
        subscriptions: listed.map((row) => ({
          subscriptionId: row.id,
          workspaceId: row.workspaceId,
        })),
      })
    // 没走完一圈、或有平台疑似配错时数字不可信：不比较也不更新
    const testMissing = gone.length - real.length
    if (!circled || mismatched.size || testMissing === state.testMissing) return
    if (await options.notify?.({ kind: 'test_missing', count: testMissing }))
      state.testMissing = testMissing
  }
}

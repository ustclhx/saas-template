import type { QueueBatch, QueueMessage } from '@saas/platform'
import { AppError } from '@saas/shared'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  createDb: vi.fn(),
  runtime: vi.fn(),
  flush: vi.fn(),
  compensation: vi.fn(),
  expiration: vi.fn(),
  annual: vi.fn(),
  hold: vi.fn(),
  subscription: vi.fn(),
  credits: vi.fn(),
  cleanup: vi.fn(),
  claims: vi.fn(),
  heartbeat: vi.fn(),
  workspace: vi.fn(),
  deletion: vi.fn(),
  claim: vi.fn(),
  check: vi.fn(),
}))
// 计费调度测试固定启用两个 Provider，不依赖生成项目的功能选择。
vi.mock('../../../template.config.ts', async (original) => {
  const { default: config } = await original<typeof import('../../../template.config.ts')>()
  return {
    default: {
      ...config,
      billing: { ...config.billing, appId: 'jobs-test', providers: ['stripe', 'paypal'] },
    },
  }
})
vi.mock('@saas/billing', async (original) => ({
  ...(await original<typeof import('@saas/billing')>()),
  createPaymentRuntime: mocks.runtime,
  flushRefundNotifications: mocks.flush,
  runPendingCompensations: mocks.compensation,
  runCreditExpiration: mocks.expiration,
  runAnnualGrants: mocks.annual,
  runHoldSweep: mocks.hold,
  runSubscriptionReconciliation: mocks.subscription,
  runCreditReconciliation: mocks.credits,
  clearResolvedRefundContacts: mocks.cleanup,
  cleanupSignupBonusIpClaims: mocks.claims,
  claimDailyRun: mocks.claim,
  checkDailyRuns: mocks.check,
}))
vi.mock('@saas/db', async (original) => ({
  ...(await original<typeof import('@saas/db')>()),
  createDb: mocks.createDb,
}))

vi.mock('../src/cron/heartbeat.ts', () => ({
  HEARTBEAT_CRON: '*/5 * * * *',
  runHeartbeat: vi.fn(),
}))
vi.mock('../src/cron/deletion-cleanup.ts', () => ({ runDeletionCleanup: vi.fn() }))
vi.mock('../src/cron/metrics-daily.ts', () => ({ runMetricsDaily: vi.fn() }))
vi.mock('../src/cron/operations-heartbeat.ts', () => ({ runOperationsHeartbeat: vi.fn() }))
vi.mock('../src/cron/admin-confirmations-cleanup.ts', () => ({
  runAdminConfirmationsCleanup: vi.fn(),
}))
vi.mock('../src/cron/workspace-cleanup.ts', () => ({
  WORKSPACE_CLEANUP_CRON: '0 3 * * *',
  runWorkspaceCleanup: vi.fn(),
}))

import { BULK_JOB_MAX_CLOCK_SKEW_MS, checkBulkJobTime } from '@saas/shared/bulk-job'
import { logJobObserver } from '@saas/shared/log'
import {
  BILLING_DAILY_CRON,
  BILLING_HOURLY_CRON,
  BILLING_JOBS,
  BILLING_RETRY_CRON,
  billingJobCounts,
  billingJobOutcome,
  createBillingContext,
  dailyRunAlert,
  postprocessBillingDelivery,
  RECONCILIATION_ALERT_CAP,
  reconciliationAlerts,
  recoverBillingDeliveries,
  runBillingSchedule,
  subscriptionNotices,
} from '../src/billing.ts'
import { runDeletionCleanup } from '../src/cron/deletion-cleanup.ts'
import { runHeartbeat } from '../src/cron/heartbeat.ts'
import { runMetricsDaily } from '../src/cron/metrics-daily.ts'
import { runWorkspaceCleanup } from '../src/cron/workspace-cleanup.ts'
import { consumeJobsBatch, type JobsContext, runJobsSchedule } from '../src/handlers.ts'
import { parseOperationsMessage } from '../src/notifications/operations.ts'
import { handleBillingBatch } from '../src/queues/billing.ts'

const id = '93f577ac-e28b-4ca3-9768-05d4e2aa5649'
const env = {
  config: { PAYMENT_MODE: 'test' },
  db: { business: mocks.createDb },
  cache: {},
  emailQueue: { send: vi.fn() },
  emailTransport: { transport: 'log' },
  files: { available: true, value: { delete: vi.fn() } },
  observer: logJobObserver,
} as unknown as JobsContext
let db: ReturnType<typeof database>
let dailyRun: ReturnType<typeof fakeDailyRun>
const fakeDailyRun = () => ({
  renew: vi.fn(async () => {}),
  record: vi.fn(async () => {}),
  finish: vi.fn(async () => {}),
})
function database() {
  const results: unknown[][] = []
  const query = {
    from: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    orderBy: vi.fn().mockReturnThis(),
    limit: vi.fn().mockReturnThis(),
    // biome-ignore lint/suspicious/noThenProperty: Model Drizzle awaitable query builders.
    then: (resolve: (value: unknown[]) => unknown) =>
      Promise.resolve(results.shift() ?? []).then(resolve),
  }
  return {
    results,
    query,
    select: vi.fn(() => query),
    insert: vi.fn(() => ({ values: vi.fn().mockResolvedValue(undefined) })),
  }
}
function message(body: unknown) {
  return {
    body,
    id: 'queue-message',
    attempts: 2,
    ack: vi.fn(),
    retry: vi.fn(),
  } as unknown as QueueMessage<unknown>
}
beforeEach(() => {
  vi.clearAllMocks()
  db = database()
  mocks.createDb.mockReturnValue(db)
  mocks.runtime.mockReturnValue({ providers: {} })
  mocks.flush.mockResolvedValue({ queued: 0, failures: [] })
  mocks.compensation.mockResolvedValue({ claimed: 0, completed: 0, failed: 0 })
  for (const run of [mocks.expiration, mocks.annual, mocks.hold, mocks.subscription, mocks.credits])
    run.mockResolvedValue({ processed: 0, failures: [] })
  mocks.cleanup.mockResolvedValue({ cleared: 0 })
  mocks.claims.mockResolvedValue({ cleared: 0 })
  dailyRun = fakeDailyRun()
  mocks.claim.mockResolvedValue(dailyRun)
  mocks.check.mockResolvedValue(undefined)
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
describe('billing jobs', () => {
  it('runs credit maintenance without initializing disabled payment providers', async () => {
    const features = { billing: false, credits: true }
    for (const cron of [BILLING_HOURLY_CRON, BILLING_RETRY_CRON, BILLING_DAILY_CRON])
      await runBillingSchedule(cron, env, features)
    expect(mocks.expiration).toHaveBeenCalledOnce()
    expect(mocks.hold).toHaveBeenCalledOnce()
    expect(mocks.credits).toHaveBeenCalledOnce()
    expect(mocks.claims).toHaveBeenCalledOnce()
    expect(mocks.runtime).not.toHaveBeenCalled()
    expect(mocks.annual).not.toHaveBeenCalled()
    expect(mocks.compensation).not.toHaveBeenCalled()
    expect(mocks.subscription).not.toHaveBeenCalled()
  })
  it('routes hourly, ten-minute and daily jobs and propagates service failures without secrets', async () => {
    await runBillingSchedule(BILLING_HOURLY_CRON, env)
    expect(mocks.expiration).toHaveBeenCalledOnce()
    expect(mocks.annual).toHaveBeenCalledOnce()
    await runBillingSchedule(BILLING_RETRY_CRON, env)
    expect(mocks.hold).toHaveBeenCalledOnce()
    expect(mocks.compensation).toHaveBeenCalledOnce()
    expect(mocks.flush).toHaveBeenCalledOnce()
    mocks.subscription.mockResolvedValue({ processed: 0, failures: [{ error: 'secret=unsafe' }] })
    await expect(runBillingSchedule(BILLING_DAILY_CRON, env)).rejects.toThrow(
      'Billing jobs failed: subscription_reconciliation (1)',
    )
    expect(mocks.credits).toHaveBeenCalledOnce()
    expect(mocks.cleanup).toHaveBeenCalledOnce()
    expect(mocks.runtime).toHaveBeenCalledWith(env.config, ['stripe', 'paypal'], {
      appId: 'jobs-test',
      cache: env.cache,
      db,
    })
  })
  it('gives every job a fresh app clock so slow predecessors never trip the clock-skew guard', async () => {
    // 预发 04:00 整轮曾跑 10 分钟以上，当时排在最后的 refund_contact_cleanup 拿整轮开头的时间被误拦
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(new Date('2026-12-03T04:00:00Z'))
      const verdicts: [string, boolean][] = []
      const slowJob =
        (name: string, nowOf: (args: unknown[]) => Date) =>
        async (...args: unknown[]) => {
          // 数据库时钟取调用时的真实时间，对照任务拿到的应用时间
          verdicts.push([name, checkBulkJobTime({ appNow: nowOf(args), dbNow: new Date() }).ok])
          vi.setSystemTime(Date.now() + BULK_JOB_MAX_CLOCK_SKEW_MS + 60_000)
          return name === 'cleanup' || name === 'claims'
            ? { cleared: 0 }
            : { processed: 0, failures: [] }
        }
      const second = (args: unknown[]) => args[1] as Date
      mocks.expiration.mockImplementation(slowJob('expiration', second))
      mocks.annual.mockImplementation(slowJob('annual', second))
      mocks.hold.mockImplementation(slowJob('hold', second))
      mocks.cleanup.mockImplementation(slowJob('cleanup', second))
      mocks.claims.mockImplementation(slowJob('claims', second))
      mocks.subscription.mockImplementation(
        slowJob('subscription', (args) => (args[2] as { now: () => Date }).now()),
      )
      for (const cron of [BILLING_HOURLY_CRON, BILLING_RETRY_CRON, BILLING_DAILY_CRON])
        await runBillingSchedule(cron, env)
      expect(verdicts.map(([name]) => name).sort()).toEqual(
        ['annual', 'claims', 'cleanup', 'expiration', 'hold', 'subscription'].sort(),
      )
      expect(verdicts.filter(([, ok]) => !ok)).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })
  it('runs the jobs that only touch the local database before the slow remote reconciliation', () => {
    const daily = BILLING_JOBS.filter((job) => job.cron === BILLING_DAILY_CRON).map((job) => job.id)
    expect(daily).toEqual([
      'refund_contact_cleanup',
      'signup_bonus_ip_claim_cleanup',
      'credit_reconciliation',
      'subscription_reconciliation',
    ])
  })
  it('reports each job as completed, stopped or failed', () => {
    const guard = (
      tripped: { reason: 'clock-skew' | 'rows-out-of-range' }[],
      capReached = false,
    ) => ({
      processed: 0,
      capReached,
      tripped,
    })
    expect(billingJobOutcome({ failures: [] })).toBe('completed')
    expect(billingJobOutcome({ cleared: 3 })).toBe('completed')
    // 只跳过区间外个别行，其余照常处理
    expect(billingJobOutcome({ cleared: 3, guard: guard([{ reason: 'rows-out-of-range' }]) })).toBe(
      'completed',
    )
    // 时间防护跳过整轮、到达每轮上限：剩余留到下一轮
    expect(billingJobOutcome({ cleared: 0, guard: guard([{ reason: 'clock-skew' }]) })).toBe(
      'stopped',
    )
    expect(billingJobOutcome({ failures: [], guard: guard([], true) })).toBe('stopped')
    expect(billingJobOutcome({ failures: [], incomplete: true })).toBe('stopped')
    expect(billingJobOutcome({ failures: [{}], guard: guard([], true) })).toBe('failed')
    expect(billingJobOutcome({ failed: 1 })).toBe('failed')
    expect(billingJobOutcome(undefined)).toBe('failed')
  })
  it('logs each scheduled job outcome without identifiers, including recovery stopped at its cap', async () => {
    const lines: Record<string, unknown>[] = []
    const jobCounts: Record<string, Record<string, number>> = {}
    vi.spyOn(console, 'log').mockImplementation((line: string) => {
      lines.push(JSON.parse(line))
    })
    const finished = () =>
      Object.fromEntries(
        lines
          .filter((line) => line.event === 'billing.job_finished')
          .map(({ job, outcome, durationMs, counts, ...rest }) => {
            // 载荷只有任务、结果、处理量、耗时与日志上下文，没有结果里的订阅、空间或用户编号
            expect(Object.keys(rest).sort()).toEqual(['event', 'level'])
            expect(typeof durationMs).toBe('number')
            for (const value of Object.values(counts as Record<string, unknown>))
              expect(typeof value).toBe('number')
            jobCounts[job as string] = counts as Record<string, number>
            return [job, outcome]
          }),
      )
    // 回调补跑取满 100 条（均已补跑过，直接跳过）：可能还有积压，记为提前结束
    db.results.push(Array.from({ length: 100 }, (_, index) => ({ id: `${index}` })))
    for (let index = 0; index < 100; index++)
      db.results.push([{ id: `${index}`, status: 'ignored' }], [{ id: 'marker' }])
    await runBillingSchedule(BILLING_RETRY_CRON, env)
    expect(finished()).toEqual({
      hold_sweep: 'completed',
      delivery_recovery: 'stopped',
      compensation: 'completed',
      refund_notifications: 'completed',
    })
    lines.length = 0
    mocks.cleanup.mockResolvedValue({
      cleared: 0,
      guard: { processed: 0, capReached: false, tripped: [{ reason: 'clock-skew' }] },
    })
    mocks.subscription.mockResolvedValue({ processed: 0, failures: [{ workspaceId: id }] })
    await expect(runBillingSchedule(BILLING_DAILY_CRON, env)).rejects.toThrow()
    expect(finished()).toEqual({
      refund_contact_cleanup: 'stopped',
      signup_bonus_ip_claim_cleanup: 'completed',
      subscription_reconciliation: 'failed',
      credit_reconciliation: 'completed',
    })
    // 处理量：清理记 cleared 与防护已处理数；对账的失败明细只记条数，不带空间编号
    expect(jobCounts.refund_contact_cleanup).toEqual({ cleared: 0, guardProcessed: 0 })
    expect(jobCounts.subscription_reconciliation).toEqual({ processed: 0, failures: 1 })
  })
  it('billingJobCounts keeps numbers, counts arrays and never copies identifiers', () => {
    expect(
      billingJobCounts({
        cleared: 4,
        guard: { processed: 4, capReached: false, tripped: [] },
      } as never),
    ).toEqual({ cleared: 4, guardProcessed: 4 })
    const counts = billingJobCounts({
      processed: 3,
      failures: [{ workspaceId: 'ws-secret' }, { workspaceId: 'ws-2' }],
    } as never)
    expect(counts).toEqual({ processed: 3, failures: 2 })
    expect(JSON.stringify(counts)).not.toContain('ws-secret')
    expect(billingJobCounts(undefined)).toEqual({})
  })
  it('acks invalid envelopes without initializing providers or touching the database', async () => {
    const messages = [
      message(null),
      message({ v: 2, deliveryId: id }),
      message({ v: 1, deliveryId: 'not-uuid' }),
    ]
    await handleBillingBatch({ messages } as unknown as QueueBatch<unknown>, env)
    for (const entry of messages) {
      expect(entry.ack).toHaveBeenCalledOnce()
      expect(entry.retry).not.toHaveBeenCalled()
    }
    expect(mocks.createDb).not.toHaveBeenCalled()
    expect(mocks.runtime).not.toHaveBeenCalled()
  })
  it.each([
    { status: 400, attempts: 2, code: 'BILLING_FAILURE', retryable: false },
    { status: 503, attempts: 6, code: 'BILLING_FAILURE', retryable: true },
  ])('records Node terminal failure $code before confirming', async (failure) => {
    mocks.runtime.mockImplementationOnce(() => {
      throw new AppError('BILLING_FAILURE', 'Unavailable', { status: failure.status })
    })
    const entry = { ...message({ v: 1, deliveryId: id }), attempts: failure.attempts }
    let finish!: () => void
    const persisted = new Promise<void>((resolve) => {
      finish = resolve
    })
    const failed = vi.fn(async () => {
      await persisted
      entry.ack()
    })
    const consuming = handleBillingBatch(
      { messages: [entry] } as unknown as QueueBatch<unknown>,
      env,
      logJobObserver,
      { deadLetters: { failed } },
    )
    await vi.waitFor(() =>
      expect(failed).toHaveBeenCalledWith(entry, {
        code: failure.code,
        retryable: failure.retryable,
      }),
    )
    expect(entry.ack).not.toHaveBeenCalled()
    finish()
    await consuming
    expect(entry.ack).toHaveBeenCalledOnce()
    expect(entry.retry).not.toHaveBeenCalled()
  })
  it('retries a terminal failure when no dead-letter sink is supplied', async () => {
    mocks.runtime.mockImplementationOnce(() => {
      throw new AppError('BAD_INPUT', 'Invalid', { status: 400 })
    })
    const entry = { ...message({ v: 1, deliveryId: id }), attempts: 6 }
    await handleBillingBatch({ messages: [entry] } as unknown as QueueBatch<unknown>, env)
    expect(entry.retry).toHaveBeenCalledWith({ delaySeconds: 900 })
    expect(entry.ack).not.toHaveBeenCalled()
  })
  it('reports failed dead-letter persistence only after processing the remaining messages', async () => {
    mocks.runtime.mockImplementationOnce(() => {
      throw new AppError('BAD_INPUT', 'Invalid', { status: 400 })
    })
    const invalid = message(null)
    const failedEntry = message({ v: 1, deliveryId: id })
    const success = message({ v: 1, deliveryId: id })
    db.results.push([{ id, status: 'ignored' }], [{ id: 'marker' }])
    const failed = vi.fn().mockRejectedValue(new Error('Persistence unavailable'))
    await expect(
      handleBillingBatch(
        { messages: [invalid, failedEntry, success] } as unknown as QueueBatch<unknown>,
        env,
        logJobObserver,
        { deadLetters: { failed } },
      ),
    ).rejects.toThrow('Events queue batch failed')
    expect(failed).toHaveBeenCalledOnce()
    expect(failedEntry.ack).not.toHaveBeenCalled()
    expect(failedEntry.retry).not.toHaveBeenCalled()
    expect(invalid.ack).toHaveBeenCalledOnce()
    expect(success.ack).toHaveBeenCalledOnce()
  })
  it('records disabled billing without initializing payment providers', async () => {
    const entry = message({ v: 1, deliveryId: id })
    const failed = vi.fn().mockResolvedValue(undefined)
    await handleBillingBatch(
      { messages: [entry] } as unknown as QueueBatch<unknown>,
      env,
      logJobObserver,
      { billingEnabled: false, deadLetters: { failed } },
    )
    expect(failed).toHaveBeenCalledWith(entry, { code: 'BILLING_DISABLED', retryable: false })
    expect(mocks.runtime).not.toHaveBeenCalled()
    expect(mocks.createDb).not.toHaveBeenCalled()
    expect(entry.ack).not.toHaveBeenCalled()
    expect(entry.retry).not.toHaveBeenCalled()
  })
  it('leaves notification failures unmarked and retries the same persisted delivery successfully', async () => {
    const entry = message({ v: 1, deliveryId: id })
    db.results.push([{ id, status: 'processed' }], [])
    mocks.flush.mockResolvedValueOnce({ queued: 0, failures: ['refund-id'] })
    await handleBillingBatch({ messages: [entry] } as unknown as QueueBatch<unknown>, env)
    expect(entry.retry).toHaveBeenCalledWith({ delaySeconds: 60 })
    expect(entry.ack).not.toHaveBeenCalled()
    expect(db.insert).not.toHaveBeenCalled()
    db.results.push([{ id, status: 'processed' }], [])
    await handleBillingBatch({ messages: [entry] } as unknown as QueueBatch<unknown>, env)
    expect(entry.ack).toHaveBeenCalledOnce()
    expect(db.insert).toHaveBeenCalledOnce()
    expect(mocks.compensation).toHaveBeenCalledTimes(2)
    expect(mocks.flush.mock.invocationCallOrder[1]).toBeLessThan(
      mocks.compensation.mock.invocationCallOrder[1] ?? 0,
    )
  })
  it('rejects uncommitted deliveries and skips marked deliveries', async () => {
    const context = createBillingContext(env)
    db.results.push([{ id, status: 'failed' }])
    await expect(postprocessBillingDelivery(context, id)).rejects.toThrow('not committed')
    db.results.push([{ id, status: 'ignored' }], [{ id: 'marker' }])
    await postprocessBillingDelivery(context, id)
    expect(mocks.flush).not.toHaveBeenCalled()
  })
  it('bounds notification-gap recovery and records only successful postprocessing', async () => {
    db.results.push([{ id }], [{ id, status: 'processed' }], [])
    expect(await recoverBillingDeliveries(createBillingContext(env))).toMatchObject({
      failures: [],
      guard: { processed: 1, capReached: false },
    })
    expect(db.query.limit).toHaveBeenCalledWith(100)
    expect(db.insert).toHaveBeenCalledOnce()
    const mail = mocks.flush.mock.calls[0]?.[0]
    await mail.queue.send({ v: 1 }, { contentType: 'json' })
    expect(env.emailQueue.send).toHaveBeenCalledWith({ v: 1 })
  })
})

it('preserves P1 dispatcher schedules and routes both billing queues', async () => {
  await runJobsSchedule('*/5 * * * *', new Date(), env)
  expect(runDeletionCleanup).toHaveBeenCalledOnce()
  expect(runHeartbeat).toHaveBeenCalledOnce()
  await runJobsSchedule('0 3 * * *', new Date(), env)
  expect(runWorkspaceCleanup).toHaveBeenCalledOnce()
  // 每日指标汇总与空间清理共用 03:00 触发器
  expect(runMetricsDaily).toHaveBeenCalledOnce()
  await runJobsSchedule(BILLING_HOURLY_CRON, new Date(), env)
  expect(mocks.annual).toHaveBeenCalledOnce()
  for (const queue of ['events', 'events-staging', 'events-production']) {
    const entry = message({ v: 1, deliveryId: id })
    db.results.push([{ id, status: 'ignored' }], [{ id: 'marker' }])
    await consumeJobsBatch({ queue, messages: [entry] } as unknown as QueueBatch<unknown>, env)
    expect(entry.ack).toHaveBeenCalledOnce()
  }
})

it('reports failed compensation and still flushes durable notifications on the retry schedule', async () => {
  mocks.compensation.mockResolvedValueOnce({ claimed: 1, completed: 0, failed: 1 })
  await expect(runBillingSchedule(BILLING_RETRY_CRON, env)).rejects.toThrow('compensation (1)')
  expect(mocks.flush).toHaveBeenCalledOnce()
})

it('missing payment credentials keep both providers unavailable without remote requests', async () => {
  const billing = await vi.importActual<typeof import('@saas/billing')>('@saas/billing')
  const remote = vi.fn()
  const runtime = billing.createPaymentRuntime({ PAYMENT_MODE: 'test' }, ['stripe', 'paypal'], {
    fetch: remote,
  })
  expect(runtime.providers).toEqual({})
  expect(runtime.readiness).toEqual([
    { id: 'stripe', available: false },
    { id: 'paypal', available: false },
  ])
  expect(remote).not.toHaveBeenCalled()
})

it('enqueues reconciliation failures after the existing durable audit and preserves cron failure reporting', async () => {
  const send = vi.fn().mockRejectedValue(new Error('queue offline'))
  const workspaceId = '93f577ac-e28b-4ca3-9768-05d4e2aa5649'
  mocks.credits.mockImplementationOnce(async (_db, { alert }) => {
    await alert({
      job: 'credit_reconciliation',
      workspaceId,
      targetId: workspaceId,
      error: 'private',
    })
    return { processed: 0, failures: [{ workspaceId }] }
  })
  await expect(
    runBillingSchedule(BILLING_DAILY_CRON, { ...env, eventsQueue: { send, sendBatch: vi.fn() } }),
  ).rejects.toThrow('credit_reconciliation (1)')
  expect(send.mock.calls[0]?.[0]).toMatchObject({
    v: 1,
    operations: [{ event: 'reconciliation.failed', workspaceId }],
  })
  expect(JSON.stringify(send.mock.calls)).not.toContain('private')
  expect(mocks.cleanup).toHaveBeenCalledOnce()
})

it('payment configuration failure prevents scheduled work and keeps billing deliveries retryable', async () => {
  mocks.runtime.mockImplementation(() => {
    throw new AppError('BILLING_UNAVAILABLE', 'Payment configuration unavailable', { status: 503 })
  })
  await expect(runBillingSchedule(BILLING_DAILY_CRON, env)).rejects.toMatchObject({ status: 503 })
  expect(mocks.subscription).not.toHaveBeenCalled()
  expect(mocks.credits).not.toHaveBeenCalled()
  // 没能开始也要收尾，由它记为没跑完并告警
  expect(dailyRun.record).not.toHaveBeenCalled()
  expect(dailyRun.finish).toHaveBeenCalledOnce()
  // 每小时检查不受支付配置影响
  await expect(runBillingSchedule(BILLING_HOURLY_CRON, env)).rejects.toMatchObject({ status: 503 })
  expect(mocks.check).toHaveBeenCalledOnce()
  const entry = message({ v: 1, deliveryId: id })
  await handleBillingBatch({ messages: [entry] } as unknown as QueueBatch<unknown>, env)
  expect(entry.retry).toHaveBeenCalledWith({ delaySeconds: 60 })
  expect(entry.ack).not.toHaveBeenCalled()
  expect(db.select).not.toHaveBeenCalled()
  expect(db.insert).not.toHaveBeenCalled()
})

it.each(['workspace', 'metrics'] as const)(
  'runs both daily maintenance jobs when %s fails',
  async (failure) => {
    const workspace = vi.mocked(runWorkspaceCleanup)
    const metrics = vi.mocked(runMetricsDaily)
    workspace.mockResolvedValueOnce(undefined)
    metrics.mockResolvedValueOnce(undefined)
    if (failure === 'workspace')
      workspace.mockReset().mockRejectedValueOnce(new Error('Workspace unavailable'))
    else metrics.mockReset().mockRejectedValueOnce(new Error('Metrics unavailable'))
    await expect(runJobsSchedule('0 3 * * *', new Date(), env)).rejects.toThrow(
      'Daily maintenance cron failed',
    )
    expect(workspace).toHaveBeenCalledOnce()
    expect(metrics).toHaveBeenCalledOnce()
  },
)

it('对账告警每轮最多 10 条明细与 1 条汇总，sourceId 只含 UTC 日与序号，当天重跑不产生新键', async () => {
  const send = vi.fn().mockResolvedValue(undefined)
  const queue = { send, sendBatch: vi.fn() }
  const run = async () => {
    const alerts = reconciliationAlerts(queue, '2026-11-25')
    for (let index = 0; index < 300; index++) await alerts.alert({ workspaceId: id })
    await alerts.flush()
  }
  await run()
  const first = send.mock.calls.map(([body]) => body.operations[0])
  expect(first).toHaveLength(RECONCILIATION_ALERT_CAP + 1)
  expect(first.at(-1)).toEqual({
    event: 'reconciliation.failed',
    sourceId: 'reconciliation:2026-11-25:summary',
    count: 300,
  })
  expect(first[0]).toEqual({
    event: 'reconciliation.failed',
    sourceId: 'reconciliation:2026-11-25:1',
    workspaceId: id,
  })
  send.mockClear()
  await run()
  const rerun = send.mock.calls.map(([body]) => body.operations[0].sourceId)
  expect(rerun).toEqual(first.map((event) => event.sourceId))
})

it('计费子任务的防护结果被上报：区间外行数触发去重告警', async () => {
  const send = vi.fn().mockResolvedValue(undefined)
  vi.spyOn(console, 'error').mockImplementation(() => {})
  mocks.expiration.mockResolvedValueOnce({
    processed: 0,
    failures: [],
    guard: {
      processed: 0,
      capReached: false,
      tripped: [{ reason: 'rows-out-of-range', count: 2 }],
    },
  })
  await runBillingSchedule(BILLING_HOURLY_CRON, {
    ...env,
    eventsQueue: { send, sendBatch: vi.fn() },
  })
  expect(send.mock.calls[0]?.[0].operations[0]).toMatchObject({
    event: 'ops.bulk_job.guard_tripped',
    sourceId: expect.stringMatching(/^bulk_job:credit_expiration:rows-out-of-range:/),
    count: 2,
  })
})

describe('daily run record', () => {
  const daily = (scheduledAt = new Date('2026-12-11T04:00:00Z')) =>
    runBillingSchedule(BILLING_DAILY_CRON, env, undefined, scheduledAt)
  const recorded = () => dailyRun.record.mock.calls as unknown as [string, string][]

  it('claims the scheduled day and records every job', async () => {
    mocks.subscription.mockResolvedValue({ processed: 1, failures: [], incomplete: true })
    mocks.cleanup.mockResolvedValue({
      cleared: 0,
      guard: { processed: 0, capReached: true, tripped: [] },
    })
    // 恢复执行可能已过零点，日期仍取计划时间
    await runJobsSchedule(BILLING_DAILY_CRON, new Date('2026-12-11T04:00:00Z'), env)
    expect(mocks.claim).toHaveBeenCalledWith(db, '2026-12-11', [
      'refund_contact_cleanup',
      'signup_bonus_ip_claim_cleanup',
      'credit_reconciliation',
      'subscription_reconciliation',
    ])
    expect(recorded()).toEqual([
      ['refund_contact_cleanup', 'stopped'],
      ['signup_bonus_ip_claim_cleanup', 'completed'],
      ['credit_reconciliation', 'completed'],
      ['subscription_reconciliation', 'incomplete'],
    ])
    expect(dailyRun.finish).toHaveBeenCalledOnce()
  })
  it('dates reconciliation alerts by the scheduled day, not the day it actually ran', async () => {
    const send = vi.fn().mockResolvedValue(undefined)
    mocks.credits.mockImplementation(async (_db, options) => {
      await options.alert({ workspaceId: id })
      return { processed: 0, failures: [] }
    })
    await runBillingSchedule(
      BILLING_DAILY_CRON,
      { ...env, eventsQueue: { send, sendBatch: vi.fn() } },
      undefined,
      new Date('2001-03-04T04:00:00Z'),
    )
    expect(send.mock.calls[0]?.[0].operations).toEqual([
      { event: 'reconciliation.failed', sourceId: 'reconciliation:2001-03-04:1', workspaceId: id },
    ])
  })
  it('does nothing when the day is already done or still running', async () => {
    mocks.claim.mockResolvedValue(null)
    await daily()
    expect(mocks.runtime).not.toHaveBeenCalled()
    expect(mocks.credits).not.toHaveBeenCalled()
  })
  it('records a thrown job as cut short, single failures as failed, and continues with the rest', async () => {
    mocks.cleanup.mockRejectedValue(new Error('down'))
    mocks.credits.mockResolvedValue({ processed: 1, failures: [{ workspaceId: id }] })
    await expect(daily()).rejects.toThrow('Billing jobs failed')
    expect(recorded()).toEqual([
      ['refund_contact_cleanup', 'incomplete'],
      ['signup_bonus_ip_claim_cleanup', 'completed'],
      ['credit_reconciliation', 'failed'],
      ['subscription_reconciliation', 'completed'],
    ])
  })
  it('stops before the remaining jobs once another run took over', async () => {
    dailyRun.renew.mockResolvedValueOnce(undefined).mockRejectedValue(new Error('taken over'))
    await expect(daily()).rejects.toThrow()
    expect(mocks.cleanup).toHaveBeenCalledOnce()
    expect(mocks.credits).not.toHaveBeenCalled()
    expect(mocks.subscription).not.toHaveBeenCalled()
  })
  it('renews the lease during subscription reconciliation', async () => {
    mocks.subscription.mockImplementation(async (_db, _providers, options) => {
      const before = dailyRun.renew.mock.calls.length
      await options.onProgress()
      expect(dailyRun.renew.mock.calls.length).toBe(before + 1)
      return { processed: 0, failures: [] }
    })
    await daily()
    expect(mocks.subscription).toHaveBeenCalledOnce()
  })
  it('queues one alert per day, and reports whether it was queued so the hourly check can retry', async () => {
    const send = vi.fn().mockResolvedValue(undefined)
    const run = { day: '2026-12-11', unfinished: 2 }
    expect(await dailyRunAlert({ send, sendBatch: vi.fn() })(run)).toBe(true)
    expect(send.mock.calls[0]?.[0].operations).toEqual([
      { event: 'billing.daily_incomplete', sourceId: 'billing_daily:2026-12-11', count: 2 },
    ])
    send.mockRejectedValue(new Error('queue offline'))
    expect(await dailyRunAlert({ send, sendBatch: vi.fn() })(run)).toBe(false)
    expect(await dailyRunAlert(undefined)(run)).toBe(false)
  })
  it('checks past runs every hour; a failed check neither blocks the hourly jobs nor passes silently', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    mocks.check.mockRejectedValue(new Error('database down'))
    await expect(runBillingSchedule(BILLING_HOURLY_CRON, env)).rejects.toThrow('daily_run_check')
    expect(mocks.expiration).toHaveBeenCalledOnce()
    expect(mocks.annual).toHaveBeenCalledOnce()
    await runBillingSchedule(BILLING_RETRY_CRON, env)
    expect(mocks.check).toHaveBeenCalledOnce()
  })
})

it('maps subscription notices to daily events that the consumer accepts', async () => {
  const send = vi.fn().mockResolvedValue(undefined)
  const notify = subscriptionNotices({ send, sendBatch: vi.fn() }, '2026-12-11')
  const targets = (count: number) =>
    Array.from({ length: count }, () => ({ subscriptionId: crypto.randomUUID(), workspaceId: id }))
  const [one] = targets(1)
  await notify({ kind: 'missing', subscriptions: one ? [one] : [] })
  await notify({ kind: 'missing', subscriptions: targets(12) })
  await notify({ kind: 'cancel_unconfirmed', subscriptions: targets(12) })
  await notify({ kind: 'provider_mismatch', provider: 'paypal', count: 6 })
  await notify({ kind: 'test_missing', count: 0 })
  const sent = send.mock.calls.map(([body]) => {
    const parsed = parseOperationsMessage(body)
    expect(parsed?.operations).toEqual(body.operations)
    return body.operations
  })
  expect(sent.map((operations) => operations.length)).toEqual([1, 11, 11, 1, 1])
  expect(sent[0]).toEqual([
    {
      event: 'reconciliation.subscription_missing',
      sourceId: `subscription_missing:${one?.subscriptionId}:2026-12-11`,
      workspaceId: id,
    },
  ])
  expect(sent[1].at(-1)).toEqual({
    event: 'reconciliation.subscription_missing',
    sourceId: 'subscription_missing:summary:2026-12-11',
    count: 12,
  })
  expect(sent[3]).toEqual([
    {
      event: 'reconciliation.provider_mismatch',
      sourceId: 'provider_mismatch:paypal:2026-12-11',
      count: 6,
    },
  ])
  expect(sent[4]).toEqual([
    {
      event: 'reconciliation.test_subscriptions_missing',
      sourceId: 'test_subscriptions_missing:0:2026-12-11',
      count: 0,
    },
  ])
})

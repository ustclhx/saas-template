import {
  createExecutionContext,
  createMessageBatch,
  createScheduledController,
  getQueueResult,
} from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { billingDailyRun, createDb, readLastCronAt } from '@saas/db'
import { eq, inArray } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import templateConfig from '../../../template.config.ts'
import { BILLING_DAILY_CRON, BILLING_HOURLY_CRON, BILLING_RETRY_CRON } from '../src/billing.ts'
import { HEARTBEAT_CRON } from '../src/cron/heartbeat.ts'
import worker from '../src/index.ts'

const db = createDb(env.HYPERDRIVE)
const migrator = createDb(env.HYPERDRIVE_MIGRATOR)
const day = '2001-03-04'
const interrupted = '2001-03-05'
let existing: string[] = []
const errors: string[] = []
const send = vi.fn(async (_: unknown) => {})
const fetchMock = vi.fn(async () => new Response('{}', { status: 500 }))

beforeEach(async () => {
  existing = (await db.select({ day: billingDailyRun.day }).from(billingDailyRun)).map((r) => r.day)
  send.mockClear()
  fetchMock.mockClear()
  vi.stubGlobal('fetch', fetchMock)
  errors.length = 0
  for (const method of ['log', 'warn'] as const)
    vi.spyOn(console, method).mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation((line) => void errors.push(String(line)))
})
afterEach(async () => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  const days = (await db.select({ day: billingDailyRun.day }).from(billingDailyRun))
    .map((r) => r.day)
    .filter((each) => !existing.includes(each))
  if (days.length) await migrator.delete(billingDailyRun).where(inArray(billingDailyRun.day, days))
})

/** 支付密钥齐全，只有模式填错或没填：任何一次真的请求都会落到 fetchMock */
const broken = (mode: string | undefined) =>
  ({
    ...env,
    SENTRY_ENVIRONMENT: 'staging',
    PAYMENT_MODE: mode,
    STRIPE_SECRET_KEY: 'sk_test_fixture',
    STRIPE_WEBHOOK_SECRET: 'fixture',
    PAYPAL_CLIENT_ID: 'fixture',
    PAYPAL_CLIENT_SECRET: 'fixture',
    PAYPAL_WEBHOOK_ID: 'fixture',
    EVENTS_QUEUE: { send, sendBatch: vi.fn() },
  }) as unknown as Cloudflare.Env
const trigger = (cron: string, target: Cloudflare.Env) =>
  worker.scheduled(
    createScheduledController({ cron, scheduledTime: new Date(`${day}T04:00:00Z`) }),
    target,
  )
const alerts = () =>
  send.mock.calls.flatMap(([body]) => (body as { operations: { sourceId: string }[] }).operations)
const stored = async (each: string) =>
  (await db.select().from(billingDailyRun).where(eq(billingDailyRun.day, each)))[0]

describe.runIf(templateConfig.billing.enabled).each([
  ['填错', 'production'],
  ['留空', ''],
  ['没填', undefined],
])('PAYMENT_MODE %s', (_, mode) => {
  it('心跳照写；当天记为没跑完并告警；每小时检查照常', async () => {
    const target = broken(mode)
    const before = Date.now()
    await trigger(HEARTBEAT_CRON, target)
    expect(Date.parse((await readLastCronAt(db)) ?? '')).toBeGreaterThanOrEqual(before - 1_000)

    await expect(trigger(BILLING_DAILY_CRON, target)).rejects.toThrow('configuration')
    expect(await stored(day)).toMatchObject({ status: 'incomplete', jobs: {} })
    expect((await stored(day))?.alertedAt).not.toBeNull()
    expect(alerts()).toEqual([
      { event: 'billing.daily_incomplete', sourceId: `billing_daily:${day}`, count: 3 },
    ])

    await db.insert(billingDailyRun).values({
      day: interrupted,
      runId: crypto.randomUUID(),
      status: 'running',
      expectedJobs: ['credit_reconciliation'],
      startedAt: new Date('2001-03-05T04:00:00Z'),
      leaseUntil: new Date('2001-03-05T04:02:00Z'),
    })
    await expect(trigger(BILLING_HOURLY_CRON, target)).rejects.toThrow('configuration')
    expect((await stored(interrupted))?.status).toBe('interrupted')
    expect(alerts()).toContainEqual({
      event: 'billing.daily_incomplete',
      sourceId: `billing_daily:${interrupted}`,
      count: 1,
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('定时与队列的支付入口都直接报错，不发出任何支付请求', async () => {
    const target = broken(mode)
    for (const cron of [BILLING_DAILY_CRON, BILLING_HOURLY_CRON, BILLING_RETRY_CRON])
      await expect(trigger(cron, target)).rejects.toThrow()
    const batch = createMessageBatch('events', [
      {
        id: 'delivery',
        timestamp: new Date(),
        attempts: 1,
        body: { v: 1, deliveryId: crypto.randomUUID() },
      },
    ])
    const ctx = createExecutionContext()
    await worker.queue(batch, target, ctx)
    const result = await getQueueResult(batch, ctx)
    expect(result.retryMessages).toMatchObject([{ msgId: 'delivery' }])
    expect(errors.filter((line) => line.includes('billing.runtime_invalid'))).toHaveLength(4)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

import {
  auditLog,
  billingCompensation,
  billingCustomer,
  createDb,
  creditDebt,
  creditGrant,
  creditHold,
  creditHoldAllocation,
  creditLedger,
  member,
  organization,
  payment,
  paymentRefund,
  plan,
  planPrice,
  purchase,
  refundRequest,
  subscription,
  user,
  webhookEvent,
} from '@saas/db'
import { eq, inArray } from 'drizzle-orm'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createCompensationFailureHandler, runPendingCompensations } from './compensation.ts'
import { applyBillingEvent, createBillingEventHandler, prepareBillingEvents } from './events.ts'
import { processWebhook } from './pipeline.ts'
import type {
  NormalizedEvent,
  PaymentProvider,
  PaymentSnapshot,
  SubscriptionSnapshot,
} from './provider.ts'

const testEnv = (globalThis as unknown as { process: { env: Record<string, string | undefined> } })
  .process.env
const url = testEnv.BILLING_TEST_DATABASE_URL
if (!url) throw new Error('Missing isolated billing test database')
const db = createDb({ connectionString: url })
// audit_log 对 app 只追加（@saas/db 迁移 0009），审计行由 migrator 清理
const migrator = createDb({ connectionString: testEnv.MIGRATION_DATABASE_URL ?? '' })
const id = () => crypto.randomUUID()
const now = new Date('2030-01-31T12:00:00Z')
let ws: string,
  otherWs: string,
  uid: string,
  planId: string,
  priceId: string,
  subId: string,
  orderId: string
let snapshot: SubscriptionSnapshot
let provider: PaymentProvider
let deliveryIds: string[] = []
const metadata = () => ({ workspaceId: ws, userId: uid, planPriceId: priceId })
const paid = (overrides: Partial<PaymentSnapshot> = {}): NormalizedEvent => ({
  provider: 'stripe',
  type: 'payment.succeeded',
  occurredAt: now,
  raw: {},
  payment: {
    providerPaymentId: `pi-${id()}`,
    providerSubscriptionId: subId,
    kind: 'initial',
    period: { start: now, end: new Date('2030-02-28T12:00:00Z') },
    providerCustomerId: `customer-${ws}`,
    amount: 1000,
    currency: 'USD',
    paidAt: now,
    refundedAmount: null,
    status: 'succeeded',
    metadata: null,
    raw: {},
    ...overrides,
  } as PaymentSnapshot,
})
async function apply(events: NormalizedEvent[]) {
  const prepared = await prepareBillingEvents(events, db, { stripe: provider, paypal: provider })
  await db.transaction(async (tx) => {
    for (const event of events) await applyBillingEvent(tx, event, prepared, { now: () => now })
  })
}
beforeEach(async () => {
  deliveryIds = []
  ws = id()
  otherWs = id()
  uid = id()
  planId = id()
  priceId = id()
  subId = `sub-${id()}`
  orderId = `order-${id()}`
  await db.insert(user).values({ id: uid, name: 'Events', email: `${uid}@example.test` })
  await db.insert(organization).values([
    { id: ws, name: 'Events', slug: ws },
    { id: otherWs, name: 'Other', slug: otherWs },
  ])
  await db.insert(member).values({ id: id(), organizationId: ws, userId: uid, role: 'owner' })
  await db.insert(plan).values({
    id: planId,
    key: planId,
    name: 'Events',
    type: 'subscription',
    credits: 10,
    features: {
      models: [],
      maxConcurrentTasks: 1,
      maxSeats: 1,
      storageGb: 1,
      publicApi: false,
      priorityQueue: false,
      watermark: false,
    },
  })
  await db.insert(planPrice).values({
    id: priceId,
    planId,
    provider: 'stripe',
    providerPriceId: priceId,
    interval: 'month',
    amount: 1000,
    currency: 'USD',
  })
  snapshot = {
    providerSubscriptionId: subId,
    providerCustomerId: `customer-${ws}`,
    providerPriceId: priceId,
    status: 'active',
    remoteStatus: 'active',
    currentPeriodStart: null,
    currentPeriodEnd: null,
    cancelAtPeriodEnd: false,
    canceledAt: null,
    trialEnd: null,
    pastDueSince: null,
    metadata: metadata(),
    raw: { status: 'active' },
  }
  provider = {
    id: 'stripe',
    capabilities: {
      refundsViaApi: true,
      portal: false,
      changePlan: false,
      merchantOfRecord: false,
    },
    cancelSubscription: vi.fn(async () => {}),
    refund: vi.fn(async () => ({ providerRefundId: 'refund-compensated' })),
    getSubscription: vi.fn(async () => snapshot),
    getOrder: vi.fn(async () => ({
      providerOrderId: orderId,
      providerCustomerId: `customer-${ws}`,
      providerPriceId: priceId,
      status: 'paid',
      amount: 1000,
      currency: 'USD',
      metadata: metadata(),
      raw: {},
    })),
  } as unknown as PaymentProvider
})
afterEach(async () => {
  if (deliveryIds.length)
    await db.delete(webhookEvent).where(inArray(webhookEvent.providerEventId, deliveryIds))
  const w = [ws, otherWs]
  const holds = await db.select().from(creditHold).where(inArray(creditHold.workspaceId, w))
  if (holds.length)
    await db.delete(creditHoldAllocation).where(
      inArray(
        creditHoldAllocation.holdId,
        holds.map((h) => h.id),
      ),
    )
  await db.delete(creditLedger).where(inArray(creditLedger.workspaceId, w))
  await db.delete(creditHold).where(inArray(creditHold.workspaceId, w))
  await db.delete(creditGrant).where(inArray(creditGrant.workspaceId, w))
  await db.delete(creditDebt).where(inArray(creditDebt.workspaceId, w))
  await db.delete(billingCompensation).where(inArray(billingCompensation.workspaceId, w))
  await db.delete(refundRequest).where(inArray(refundRequest.workspaceId, w))
  await db.delete(paymentRefund).where(inArray(paymentRefund.workspaceId, w))
  await db.delete(payment).where(inArray(payment.workspaceId, w))
  await db.delete(purchase).where(inArray(purchase.workspaceId, w))
  await db.delete(subscription).where(inArray(subscription.workspaceId, w))
  await db.delete(billingCustomer).where(inArray(billingCustomer.workspaceId, w))
  await migrator.delete(auditLog).where(inArray(auditLog.workspaceId, w))
  await migrator.delete(auditLog).where(eq(auditLog.targetId, subId))
  await db.delete(member).where(inArray(member.organizationId, w))
  await db.delete(organization).where(inArray(organization.id, w))
  await db.delete(user).where(eq(user.id, uid))
  await db.delete(planPrice).where(eq(planPrice.planId, planId))
  await db.delete(plan).where(eq(plan.id, planId))
})
afterAll(() => Promise.all([db.$client.end(), migrator.$client.end()]))
const grants = () => db.select().from(creditGrant).where(eq(creditGrant.workspaceId, ws))
const payments = () => db.select().from(payment).where(eq(payment.workspaceId, ws))
const subs = () => db.select().from(subscription).where(eq(subscription.workspaceId, ws))
async function deliver(event: NormalizedEvent, deliveryId = id()) {
  deliveryIds.push(deliveryId)
  const options = createBillingEventHandler({ db, providers: { stripe: provider }, now: () => now })
  const normalized = { providerEventId: deliveryId, type: event.type, events: [event] }
  provider.verifyWebhook = vi.fn(async () => normalized)
  const result = await processWebhook({
    ...options,
    db,
    provider,
    request: new Request('https://example.test'),
    rawBody: '{}',
    onFailure: createCompensationFailureHandler(db),
  })
  return { result, deliveryId }
}
const jobs = () =>
  db.select().from(billingCompensation).where(eq(billingCompensation.workspaceId, ws))
describe('durable concurrent subscription compensation', () => {
  it.each(['activation', 'payment'] as const)(
    'deleted workspace %s queues one cancel-only job, retries and never revives or refunds on late payments',
    async (first) => {
      await db.update(organization).set({ deletedAt: now }).where(eq(organization.id, ws))
      await db.delete(member).where(eq(member.organizationId, ws))
      const activation: NormalizedEvent = {
        provider: 'stripe',
        type: 'subscription.activated',
        occurredAt: now,
        raw: {},
        subscription: snapshot,
      }
      const event = first === 'activation' ? activation : paid()
      const initial = await deliver(event)
      expect(initial.result.status).toBe('processed')
      expect((await deliver(event, initial.deliveryId)).result.status).toBe('duplicate')
      expect((await deliver(event)).result.status).toBe('processed')
      const [job] = await jobs()
      expect(await jobs()).toHaveLength(1)
      expect(job).toMatchObject({
        key: `deleted:stripe:${subId}`,
        payload: { reason: 'workspace_deleted', providerSubscriptionId: subId },
      })
      expect(job?.payload).not.toHaveProperty('winnerSubscriptionId')
      expect(job?.payload).not.toHaveProperty('payment')
      vi.mocked(provider.cancelSubscription).mockRejectedValueOnce(new Error('cancel unavailable'))
      expect(
        await runPendingCompensations({ db, workspaceIds: [ws], providers: { stripe: provider } }),
      ).toMatchObject({
        failed: 1,
        completed: 0,
      })
      expect((await jobs())[0]).toMatchObject({
        status: 'pending',
        attempts: 1,
        error: 'cancel unavailable',
      })
      expect(
        await runPendingCompensations({ db, workspaceIds: [ws], providers: { stripe: provider } }),
      ).toMatchObject({
        completed: 1,
        failed: 0,
      })
      expect(provider.cancelSubscription).toHaveBeenLastCalledWith(subId, { atPeriodEnd: false })
      const renewal = paid({ kind: 'renewal', refundedAmount: 200 })
      expect((await deliver(renewal)).result.status).toBe('processed')
      expect((await deliver(renewal)).result.status).toBe('processed')
      expect((await deliver(activation)).result.status).toBe('processed')
      expect(await jobs()).toHaveLength(1)
      expect(
        await runPendingCompensations({ db, workspaceIds: [ws], providers: { stripe: provider } }),
      ).toMatchObject({
        claimed: 0,
      })
      expect(provider.refund).not.toHaveBeenCalled()
      expect(await grants()).toEqual([])
      expect(await subs()).toMatchObject([
        { status: 'canceled', cancelAtPeriodEnd: false, currentPeriodEnd: null, raw: snapshot.raw },
      ])
      expect(await payments()).toHaveLength(first === 'payment' ? 2 : 1)
      expect((await payments()).find((p) => p.kind === 'renewal')).toMatchObject({
        amount: 1000,
        refundedAmount: 200,
      })
      expect((await jobs())[0]).toMatchObject({
        status: 'completed',
        attempts: 2,
        cancelCompleted: true,
        providerRefundId: null,
      })
    },
  )
  it.each(['SUSPENDED', 'CANCELLED', 'EXPIRED'])(
    'deleted PayPal subscription checks real %s status before immediate cancellation',
    async (remoteStatus) => {
      await db.update(organization).set({ deletedAt: now }).where(eq(organization.id, ws))
      await db.update(planPrice).set({ provider: 'paypal' }).where(eq(planPrice.id, priceId))
      provider = { ...provider, id: 'paypal' }
      snapshot = { ...snapshot, status: 'canceled', remoteStatus }
      await apply([
        {
          provider: 'paypal',
          type: 'subscription.activated',
          occurredAt: now,
          raw: snapshot.raw,
          subscription: snapshot,
        },
      ])
      expect(
        await runPendingCompensations({ db, workspaceIds: [ws], providers: { paypal: provider } }),
      ).toMatchObject({
        completed: 1,
      })
      expect(provider.getSubscription).toHaveBeenCalledTimes(1)
      if (remoteStatus === 'SUSPENDED')
        expect(provider.cancelSubscription).toHaveBeenCalledWith(subId, { atPeriodEnd: false })
      else expect(provider.cancelSubscription).not.toHaveBeenCalled()
      expect(provider.refund).not.toHaveBeenCalled()
    },
  )
  it('concurrent winner/loser preserves winner, refunds actual payment once and webhook settles without loser grants', async () => {
    const first = paid()
    const secondId = `sub-${id()}`
    const second = paid({ providerSubscriptionId: secondId })
    provider.getSubscription = vi.fn(async (remoteId) => ({
      ...snapshot,
      providerSubscriptionId: remoteId,
    }))
    const handler = createBillingEventHandler({
      db,
      providers: { stripe: provider },
      now: () => now,
    })
    const send = async (event: NormalizedEvent) => {
      const deliveryId = id()
      deliveryIds.push(deliveryId)
      const adapter = {
        ...provider,
        verifyWebhook: vi.fn(async () => ({
          providerEventId: deliveryId,
          type: event.type,
          events: [event],
        })),
      }
      return processWebhook({
        ...handler,
        db,
        provider: adapter,
        request: new Request('https://example.test'),
        rawBody: '{}',
        onFailure: createCompensationFailureHandler(db),
      })
    }
    const results = await Promise.all([send(first), send(second)])
    expect(results.map((r) => r.status).sort()).toEqual(['failed', 'processed'])
    const [job] = await jobs()
    if (!job?.payload.payment) throw new Error('Missing compensation')
    const loser = [first, second].find(
      (e) =>
        e.type === 'payment.succeeded' &&
        e.payment.providerPaymentId === job.payload.payment?.providerPaymentId,
    )
    if (loser?.type !== 'payment.succeeded') throw new Error('Missing loser')
    provider.getPayment = vi.fn(async () => loser.payment)
    expect(
      await runPendingCompensations({ db, workspaceIds: [ws], providers: { stripe: provider } }),
    ).toMatchObject({
      completed: 1,
      failed: 0,
    })
    expect(provider.cancelSubscription).toHaveBeenCalledWith(job.payload.providerSubscriptionId, {
      atPeriodEnd: false,
    })
    expect(provider.refund).toHaveBeenCalledWith(
      expect.objectContaining({
        amount: 1000,
        kind: 'initial',
        idempotencyKey: `compensation:${job.id}`,
      }),
    )
    expect((await jobs())[0]).toMatchObject({
      status: 'completed',
      providerRefundId: 'refund-compensated',
    })
    expect(
      (await payments()).find((p) => p.providerPaymentId === loser.payment.providerPaymentId),
    ).toMatchObject({ status: 'succeeded', refundedAmount: 0 })
    expect((await deliver(loser)).result.status).toBe('processed')
    expect(await grants()).toHaveLength(1)
    const refund: NormalizedEvent = {
      provider: 'stripe',
      type: 'payment.refunded',
      occurredAt: now,
      raw: {},
      providerPaymentId: loser.payment.providerPaymentId,
      providerRefundId: 'refund-compensated',
      amount: 1000,
      currency: 'USD',
      refundedAmount: 1000,
    }
    await apply([refund, refund])
    expect(
      (await payments()).find((p) => p.providerPaymentId === loser.payment.providerPaymentId)
        ?.status,
    ).toBe('refunded')
    expect(
      (await subs()).find((s) => s.providerSubscriptionId === job.payload.providerSubscriptionId),
    ).toMatchObject({ status: 'canceled', currentPeriodEnd: null })
    expect((await subs()).filter((s) => s.status === 'active')).toHaveLength(1)
    expect(
      await runPendingCompensations({ db, workspaceIds: [ws], providers: { stripe: provider } }),
    ).toMatchObject({
      claimed: 0,
    })
    expect(provider.refund).toHaveBeenCalledTimes(1)
  })
  it('checkout conflict before paid cancels, later paid creates durable refund and retry reuses its identity', async () => {
    await apply([paid()])
    subId = `sub-${id()}`
    snapshot = { ...snapshot, providerSubscriptionId: subId }
    const checkout: NormalizedEvent = {
      provider: 'stripe',
      type: 'checkout.completed',
      occurredAt: now,
      raw: {},
      providerCheckoutId: id(),
      providerCustomerId: `customer-${ws}`,
      metadata: metadata(),
      mode: 'subscription',
      providerSubscriptionId: subId,
    }
    const initial = await deliver(checkout)
    expect(initial.result.status).toBe('failed')
    expect(
      await runPendingCompensations({ db, workspaceIds: [ws], providers: { stripe: provider } }),
    ).toMatchObject({
      completed: 1,
    })
    expect((await deliver(checkout, initial.deliveryId)).result.status).toBe('processed')
    expect(provider.refund).not.toHaveBeenCalled()
    const event = paid()
    if (event.type !== 'payment.succeeded') throw new Error('Missing payment')
    provider.getPayment = vi.fn(async () => event.payment)
    expect((await deliver(event)).result.status).toBe('failed')
    if (!provider.refund) throw new Error('Missing refund adapter')
    vi.mocked(provider.refund).mockRejectedValueOnce(new Error('temporary refund outage'))
    expect(
      await runPendingCompensations({ db, workspaceIds: [ws], providers: { stripe: provider } }),
    ).toMatchObject({
      failed: 1,
    })
    const refundJob = (await jobs()).find((j) => j.payload.payment)
    expect(refundJob).toMatchObject({
      status: 'pending',
      cancelCompleted: true,
      error: 'temporary refund outage',
    })
    expect(
      await runPendingCompensations({ db, workspaceIds: [ws], providers: { stripe: provider } }),
    ).toMatchObject({
      completed: 1,
    })
    expect(vi.mocked(provider.refund).mock.calls.map((c) => c[0].idempotencyKey)).toEqual([
      `compensation:${refundJob?.id}`,
      `compensation:${refundJob?.id}`,
    ])
    expect((await deliver(event)).result.status).toBe('processed')
    expect(await grants()).toHaveLength(1)
  })
  it('recovers a lost refund response before the identity checkpoint from a fresh remote snapshot', async () => {
    await apply([paid()])
    const winner = (await subs())[0]
    subId = `sub-${id()}`
    snapshot = { ...snapshot, providerSubscriptionId: subId }
    const event = paid()
    if (event.type !== 'payment.succeeded') throw new Error('Missing payment')
    expect((await deliver(event)).result.status).toBe('failed')
    let externallyRefunded = 0
    provider.getPayment = vi.fn(
      async (): Promise<PaymentSnapshot> => ({
        ...event.payment,
        refundedAmount: externallyRefunded,
        status: externallyRefunded ? 'refunded' : 'succeeded',
      }),
    )
    if (!provider.refund) throw new Error('Missing refund adapter')
    vi.mocked(provider.refund).mockImplementationOnce(async (input) => {
      expect(input.amount).toBe(1000)
      externallyRefunded = 1000
      throw new Error('response lost after provider settlement')
    })
    expect(
      await runPendingCompensations({ db, workspaceIds: [ws], providers: { stripe: provider } }),
    ).toMatchObject({
      failed: 1,
      completed: 0,
    })
    const [job] = await jobs()
    if (!job) throw new Error('Missing compensation')
    expect(job).toMatchObject({ status: 'pending', providerRefundId: null, cancelCompleted: true })
    expect(externallyRefunded).toBe(1000)
    expect(
      await runPendingCompensations({ db, workspaceIds: [ws], providers: { stripe: provider } }),
    ).toMatchObject({
      completed: 1,
      failed: 0,
    })
    expect(provider.getPayment).toHaveBeenCalledTimes(2)
    expect(provider.refund).toHaveBeenCalledTimes(1)
    expect((await jobs())[0]).toMatchObject({ status: 'completed', providerRefundId: null })
    // Remote recovery completes compensation, but only a verified refund event settles locally.
    expect(
      (await payments()).find((p) => p.providerPaymentId === event.payment.providerPaymentId),
    ).toMatchObject({ status: 'succeeded', refundedAmount: 0 })
    expect(await db.select().from(paymentRefund).where(eq(paymentRefund.workspaceId, ws))).toEqual(
      [],
    )
    expect((await deliver(event)).result.status).toBe('processed')
    expect(await grants()).toHaveLength(1)
    expect((await subs()).find((s) => s.id === winner?.id)).toMatchObject({ status: 'active' })
    expect((await subs()).find((s) => s.providerSubscriptionId === subId)).toMatchObject({
      status: 'canceled',
      currentPeriodEnd: null,
    })
    expect(
      await runPendingCompensations({ db, workspaceIds: [ws], providers: { stripe: provider } }),
    ).toMatchObject({
      claimed: 0,
    })
    expect(provider.refund).toHaveBeenCalledTimes(1)
  })
  it('expired crash lease is atomically reclaimed and durable API identity prevents another refund', async () => {
    await apply([paid()])
    subId = `sub-${id()}`
    snapshot = { ...snapshot, providerSubscriptionId: subId, status: 'canceled' }
    // The initial conflict is observed while the remote subscription is still active.
    snapshot.status = 'active'
    const event = paid()
    if (event.type !== 'payment.succeeded') throw new Error('Missing payment')
    await deliver(event)
    const [job] = await jobs()
    if (!job) throw new Error('Missing job')
    const clock = new Date('2031-01-01')
    await db
      .update(billingCompensation)
      .set({ status: 'processing', leaseUntil: new Date('2030-01-01'), attempts: 1 })
      .where(eq(billingCompensation.id, job.id))
    snapshot.status = 'canceled'
    provider.getPayment = vi.fn(async () => event.payment)
    const runs = await Promise.all([
      runPendingCompensations({
        db,
        workspaceIds: [ws],
        providers: { stripe: provider },
        now: () => clock,
      }),
      runPendingCompensations({
        db,
        workspaceIds: [ws],
        providers: { stripe: provider },
        now: () => clock,
      }),
    ])
    expect(runs.reduce((sum, run) => sum + run.claimed, 0)).toBe(1)
    expect(provider.cancelSubscription).not.toHaveBeenCalled()
    expect(provider.refund).toHaveBeenCalledTimes(1)
    // Crash after durable refund checkpoint, before completion; no second API refund.
    await db
      .update(billingCompensation)
      .set({ status: 'processing', leaseUntil: new Date('2030-01-01') })
      .where(eq(billingCompensation.id, job.id))
    expect(
      await runPendingCompensations({
        db,
        workspaceIds: [ws],
        providers: { stripe: provider },
        now: () => clock,
      }),
    ).toMatchObject({ completed: 1 })
    expect(provider.refund).toHaveBeenCalledTimes(1)
    expect((await jobs())[0]?.attempts).toBe(3)
  })
  it('missing provider remains durable and alerts instead of silently completing', async () => {
    await apply([paid()])
    subId = `sub-${id()}`
    snapshot = { ...snapshot, providerSubscriptionId: subId }
    const event = paid()
    const initial = await deliver(event)
    expect(initial.result.status).toBe('failed')
    await deliver(event, initial.deliveryId)
    expect(await jobs()).toHaveLength(1)
    expect(await runPendingCompensations({ db, workspaceIds: [ws], providers: {} })).toMatchObject({
      failed: 1,
      completed: 0,
    })
    expect((await jobs())[0]).toMatchObject({
      status: 'pending',
      error: 'Missing compensation billing provider',
    })
    expect(
      (await db.select().from(auditLog).where(eq(auditLog.workspaceId, ws))).some(
        (a) => a.action === 'billing.subscription_compensation_failed',
      ),
    ).toBe(true)
    expect(await grants()).toHaveLength(1)
  })
  it('whole multi-event delivery eventually processes and duplicate replay never reactivates loser', async () => {
    await apply([paid()])
    subId = `sub-${id()}`
    snapshot = { ...snapshot, providerSubscriptionId: subId }
    const event = paid()
    if (event.type !== 'payment.succeeded') throw new Error('Missing payment')
    const checkout: NormalizedEvent = {
      provider: 'stripe',
      type: 'checkout.completed',
      occurredAt: now,
      raw: {},
      providerCheckoutId: id(),
      providerCustomerId: `customer-${ws}`,
      metadata: metadata(),
      mode: 'subscription',
      providerSubscriptionId: subId,
    }
    const deliveryId = id()
    deliveryIds.push(deliveryId)
    const options = createBillingEventHandler({
      db,
      providers: { stripe: provider },
      now: () => now,
    })
    provider.verifyWebhook = vi.fn(async () => ({
      providerEventId: deliveryId,
      type: 'checkout-and-paid',
      events: [checkout, event],
    }))
    provider.getPayment = vi.fn(async () => event.payment)
    const send = () =>
      processWebhook({
        ...options,
        db,
        provider,
        request: new Request('https://example.test'),
        rawBody: '{}',
        onFailure: createCompensationFailureHandler(db),
      })
    expect((await send()).status).toBe('failed')
    expect((await send()).status).toBe('failed')
    expect(await jobs()).toHaveLength(2)
    expect((await send()).status).toBe('processed')
    expect((await send()).status).toBe('duplicate')
    await runPendingCompensations({ db, workspaceIds: [ws], providers: { stripe: provider } })
    expect(await grants()).toHaveLength(1)
    expect((await subs()).find((s) => s.providerSubscriptionId === subId)).toMatchObject({
      status: 'canceled',
      currentPeriodEnd: null,
    })
  })
  // runPendingCompensations 的 workspaceIds（仅供测试）。生产 cron 不传：领取查询须与加入该选项前逐字相同
  // （文本取自加入前的实现，在其上运行本用例通过）。列清单随表结构变化，与本选项无关，从 from 开始比较。
  const CLAIM =
    ' from "billing_compensation" where (("billing_compensation"."status" = $1 or ("billing_compensation"."status" = $2 and ("billing_compensation"."lease_until" is null or "billing_compensation"."lease_until" <= $3))) and "billing_compensation"."created_at" >= $4 and "billing_compensation"."created_at" <= now()) order by "billing_compensation"."created_at" asc, "billing_compensation"."id" asc limit $5 for update skip locked'
  type Recorded = { query: string; params: unknown[] }
  /** 记录查询的数据库客户端 */
  const recording = (connectionString: string, options: { max?: number } = {}) => {
    const queries: Recorded[] = []
    const recorded = createDb(connectionString, {
      ...options,
      debug: (_connection, query, params) => queries.push({ query, params }),
    })
    return { db: recorded, queries }
  }
  /**
   * migrator 单连接会话：先建同名临时表遮蔽真表（临时表在 search_path 中优先），记录查询；close 时删表并断开。
   * 不像 cron 的同类用例那样包在手动事务里：runPendingCompensations 自己开事务，提交会连带提交外层事务。
   * 临时表只对本会话可见、随连接关闭消失；建表（like …）是自动提交的单条语句，只在该语句期间对真表
   * 持有 AccessShareLock。app 账号没有建临时表的权限，这里用 migrator 连接；查询文本与账号无关。
   */
  const shadowSession = async (tables: readonly string[]) => {
    const { db: shadow, queries } = recording(testEnv.MIGRATION_DATABASE_URL ?? '', { max: 1 })
    for (const table of tables)
      await shadow.$client.unsafe(`create temp table ${table} (like ${table} including all)`)
    return {
      db: shadow,
      queries,
      close: async () => {
        for (const table of tables) await shadow.$client.unsafe(`drop table pg_temp.${table}`)
        await shadow.$client.end()
      },
    }
  }
  /** 取出本轮唯一的领取查询（列清单之前的部分去掉） */
  const claimQuery = (queries: Recorded[]) => {
    const found = queries.filter(
      ({ query }) =>
        query.startsWith('select ') &&
        query.includes(' from "billing_compensation" where ') &&
        query.endsWith(' for update skip locked'),
    )
    queries.length = 0
    expect(found).toHaveLength(1)
    const [{ query, params }] = found as [Recorded]
    return { query: query.slice(query.indexOf(' from "billing_compensation"')), params }
  }
  it('compensation: without workspaceIds the claim query is unchanged', async () => {
    // 不限范围的调用只读到空的临时表：不领取、不调用支付渠道，也不会锁住别的用例的补偿行
    const shadow = await shadowSession(['billing_compensation'])
    try {
      expect(
        // cleanup-scope: unscoped-ok 只作用于本会话的空临时表，不调用支付渠道
        await runPendingCompensations({ db: shadow.db, providers: { stripe: provider } }),
      ).toMatchObject({ claimed: 0, completed: 0, failed: 0 })
      const claim = claimQuery(shadow.queries)
      expect(claim.query).toBe(CLAIM)
      // postgres.js 把数字参数序列化为文本
      expect(claim.params).toEqual([
        'pending',
        'processing',
        expect.any(String),
        expect.any(String),
        '25',
      ])
      expect(provider.getSubscription).not.toHaveBeenCalled()
      expect(provider.cancelSubscription).not.toHaveBeenCalled()
      expect(provider.refund).not.toHaveBeenCalled()
    } finally {
      await shadow.close()
    }
  })
  it('compensation: workspaceIds only narrows claims; an earlier job outside the scope never reaches the provider, and the scoped job behaves exactly as without workspaceIds', async () => {
    // 两条待处理的「取消 + 退款」补偿：范围外空间的那条创建更早，limit: 1 时不限范围会先领取它
    const compensation = (workspaceId: string, providerSubscriptionId: string, ageMs: number) => {
      const receipt = {
        providerPaymentId: `pi-${id()}`,
        kind: 'initial' as const,
        amount: 1000,
        currency: 'USD',
        paidAt: now.toISOString(),
        periodStart: now.toISOString(),
        periodEnd: '2030-02-28T12:00:00.000Z',
        refundedAmount: null,
        raw: {},
      }
      return {
        id: id(),
        workspaceId,
        key: `stripe:${providerSubscriptionId}:${receipt.providerPaymentId}`,
        payload: {
          provider: 'stripe' as const,
          providerSubscriptionId,
          planId,
          planPriceId: priceId,
          winnerSubscriptionId: id(),
          payment: receipt,
        },
        createdAt: new Date(Date.now() - ageMs),
      }
    }
    const outside = compensation(otherWs, `sub-${id()}`, 120_000)
    const inside = compensation(ws, subId, 60_000)
    const receipts = new Map(
      [outside, inside].map((job) => [job.payload.payment.providerPaymentId, job.payload]),
    )
    // 每轮一个新的支付渠道 mock：远端订阅仍有效（需要取消），付款与补偿记录一致（需要退款）
    const compensationProvider = () =>
      ({
        ...provider,
        getSubscription: vi.fn(async (providerSubscriptionId: string) => ({
          ...snapshot,
          providerSubscriptionId,
        })),
        cancelSubscription: vi.fn(async () => {}),
        getPayment: vi.fn(async ({ providerPaymentId }: { providerPaymentId: string }) => {
          const payload = receipts.get(providerPaymentId)
          if (!payload) throw new Error('Unknown payment')
          return {
            providerPaymentId,
            providerSubscriptionId: payload.providerSubscriptionId,
            providerCustomerId: `customer-${ws}`,
            kind: payload.payment.kind,
            period: {
              start: new Date(payload.payment.periodStart),
              end: new Date(payload.payment.periodEnd),
            },
            amount: payload.payment.amount,
            currency: payload.payment.currency,
            paidAt: new Date(payload.payment.paidAt),
            refundedAmount: 0,
            status: 'succeeded',
            metadata: null,
            raw: {},
          } satisfies PaymentSnapshot
        }),
        refund: vi.fn(async () => ({ providerRefundId: 'refund-compensated' })),
      }) as unknown as PaymentProvider
    const providerCalls = (mock: PaymentProvider) =>
      Object.fromEntries(
        (['getSubscription', 'cancelSubscription', 'getPayment', 'refund'] as const).map(
          (method) => [method, vi.mocked(mock[method] as () => unknown).mock.calls],
        ),
      )
    // 本用例那一行处理后的状态；随机 id 与写入时刻不参与比较
    const state = async (target: typeof db) => {
      const [job] = await target
        .select()
        .from(billingCompensation)
        .where(eq(billingCompensation.id, inside.id))
      const subscriptions = await target
        .select()
        .from(subscription)
        .where(eq(subscription.providerSubscriptionId, subId))
      const payments = await target
        .select()
        .from(payment)
        .where(eq(payment.providerPaymentId, inside.payload.payment.providerPaymentId))
      const audits = await target.select().from(auditLog).where(eq(auditLog.workspaceId, ws))
      if (!job) throw new Error('Missing compensation')
      const { updatedAt, ...jobState } = job
      return {
        job: jobState,
        subscriptions: subscriptions.map(
          ({ id: _id, createdAt, updatedAt, canceledAt, lastEventAt, ...row }) => ({
            ...row,
            canceledAt: canceledAt !== null,
          }),
        ),
        payments: payments.map(({ id: _id, createdAt, updatedAt, subscriptionId, ...row }) => ({
          ...row,
          subscribed: subscriptions.some((sub) => sub.id === subscriptionId),
        })),
        audits: audits
          .map(({ action, targetType, targetId, meta }) => ({
            action,
            targetType,
            targetId: targetType === 'subscription' ? 'losing-subscription' : targetId,
            meta,
          }))
          .sort((a, b) => a.action.localeCompare(b.action)),
      }
    }
    await db.insert(billingCompensation).values([outside, inside])
    const row = async (jobId: string) =>
      (await db.select().from(billingCompensation).where(eq(billingCompensation.id, jobId)))[0]
    const outsideBefore = await row(outside.id)
    const insideBefore = await row(inside.id)
    if (!outsideBefore || !insideBefore) throw new Error('Missing compensation fixture')
    const options = { now: () => now, limit: 1 }
    // 区间外探测按全库计数，库里的遗留行会让 tripped 不同；比较领取与完成情况
    const summary = ({
      claimed,
      completed,
      failed,
      guard,
    }: Awaited<ReturnType<typeof runPendingCompensations>>) => ({
      claimed,
      completed,
      failed,
      processed: guard.processed,
      capReached: guard.capReached,
    })

    // 对照：不传 workspaceIds，会话临时表里只有同一行的副本（同 id、同内容），其余表从空开始
    const shadow = await shadowSession([
      'billing_compensation',
      'subscription',
      'payment',
      'audit_log',
    ])
    const unscopedProvider = compensationProvider()
    let unscoped: { result: ReturnType<typeof summary>; state: Awaited<ReturnType<typeof state>> }
    try {
      await shadow.db.insert(billingCompensation).values(insideBefore)
      // cleanup-scope: unscoped-ok 只作用于本会话临时表里本用例那一行的副本
      const result = await runPendingCompensations({
        db: shadow.db,
        providers: { stripe: unscopedProvider },
        ...options,
      })
      expect(claimQuery(shadow.queries).query).toBe(CLAIM)
      unscoped = { result: summary(result), state: await state(shadow.db) }
    } finally {
      await shadow.close()
    }

    // 限定范围：真表中范围外的更早补偿仍在
    const scopedProvider = compensationProvider()
    const scoped = recording(url)
    try {
      const result = await runPendingCompensations({
        db: scoped.db,
        providers: { stripe: scopedProvider },
        ...options,
        workspaceIds: [ws],
      })
      expect(result).toMatchObject({ claimed: 1, completed: 1, failed: 0 })
      // 收窄后只多一个空间条件，其余文本不变
      const claim = claimQuery(scoped.queries)
      expect(claim.query).toBe(
        CLAIM.replace(
          '"created_at" <= now())',
          '"created_at" <= now() and "billing_compensation"."workspace_id" in ($5))',
        ).replace('limit $5', 'limit $6'),
      )
      expect(claim.params.slice(4)).toEqual([ws, '1'])
      // 范围内：与不传参数时对同一行的渠道调用、结果与状态变化完全相同
      expect(summary(result)).toEqual(unscoped.result)
      expect(providerCalls(scopedProvider)).toEqual(providerCalls(unscopedProvider))
      expect(scopedProvider.cancelSubscription).toHaveBeenCalledWith(subId, { atPeriodEnd: false })
      expect(scopedProvider.refund).toHaveBeenCalledWith(
        expect.objectContaining({ amount: 1000, idempotencyKey: `compensation:${inside.id}` }),
      )
      expect(await state(db)).toEqual(unscoped.state)
      expect(unscoped.state.job).toMatchObject({
        status: 'completed',
        attempts: 1,
        cancelCompleted: true,
        providerRefundId: 'refund-compensated',
      })
      // 范围外：不调用支付渠道（不查询、不取消、不退款），补偿行逐字段不变，也没有记下败方订阅与付款
      const outsideIds = [
        outside.payload.providerSubscriptionId,
        outside.payload.payment.providerPaymentId,
        outside.id,
      ]
      const sent = JSON.stringify(providerCalls(scopedProvider))
      for (const outsideId of outsideIds) expect(sent).not.toContain(outsideId)
      expect(await row(outside.id)).toEqual(outsideBefore)
      expect(
        await db.select().from(subscription).where(eq(subscription.workspaceId, otherWs)),
      ).toEqual([])
      expect(await db.select().from(payment).where(eq(payment.workspaceId, otherWs))).toEqual([])
      // 空范围与不存在的空间都不领取任何补偿
      for (const workspaceIds of [[], [id()]]) {
        expect(
          await runPendingCompensations({
            db: scoped.db,
            providers: { stripe: scopedProvider },
            ...options,
            workspaceIds,
          }),
        ).toMatchObject({ claimed: 0, completed: 0, failed: 0 })
        expect(claimQuery(scoped.queries).query).toContain(
          workspaceIds.length ? '"workspace_id" in ($5))' : '<= now() and false)',
        )
      }
      expect(providerCalls(scopedProvider)).toEqual(providerCalls(unscopedProvider))
      expect(await row(outside.id)).toEqual(outsideBefore)
    } finally {
      await scoped.db.$client.end()
    }
  })
})

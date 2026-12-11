import { AsyncLocalStorage } from 'node:async_hooks'
import { getCreditBalance, reconcileWorkspaceCredits } from '@saas/credits'
import {
  auditLog,
  billingCustomer,
  createDb,
  creditGrant,
  creditLedger,
  member,
  organization,
  payment,
  plan,
  planPrice,
  purchase,
  subscription,
  user,
} from '@saas/db'
import { getEntitlements } from '@saas/entitlements'
import { eq, inArray } from 'drizzle-orm'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { applyBillingEvent, prepareBillingEvents } from './events.ts'
import type {
  NormalizedEvent,
  OrderSnapshot,
  PaymentProvider,
  SubscriptionSnapshot,
} from './provider.ts'
import {
  type BillingServiceContext,
  cancelSubscription,
  changePlan,
  confirmCheckout,
  createCheckout,
  getPortalUrl,
  resumeSubscription,
} from './services.ts'
import { createStripeClient } from './stripe/client.ts'
import { createStripeOperations } from './stripe/operations.ts'

const url = process.env.BILLING_TEST_DATABASE_URL
if (
  !url ||
  (!/^\/saas_wt_[a-z0-9_]+$/.test(new URL(url).pathname) &&
    !(process.env.CI && new URL(url).pathname === '/saas_ci'))
)
  throw new Error('Services tests require an isolated billing database')
const db = createDb({ connectionString: url })
const migrator = createDb({ connectionString: process.env.MIGRATION_DATABASE_URL ?? '' })
const id = () => crypto.randomUUID()
let ws: string, uid: string, pid: string, sp: string, pp: string, sid: string
let ctx: BillingServiceContext
let remote: SubscriptionSnapshot
let extraPlans: string[] = []
// 按异步调用链记事务：并发的两笔请求各查各的，另一笔的事务不算到当前请求
const inTransaction = new AsyncLocalStorage<true>()
const noTransaction = () => expect(inTransaction.getStore()).toBeUndefined()
const actor = () => ({ workspaceId: ws, userId: uid })
const subInput = () => ({ ...actor(), subscriptionId: sid })
const checkout = (provider: 'stripe' | 'paypal' = 'stripe') => ({
  ...actor(),
  provider,
  planPriceId: provider === 'stripe' ? sp : pp,
  idempotencyKey: id(),
  successUrl: 'https://example.test/success',
  cancelUrl: 'https://example.test/cancel',
})
function mockProvider(provider: 'stripe' | 'paypal'): PaymentProvider {
  return {
    id: provider,
    capabilities: {
      portal: provider === 'stripe',
      changePlan: provider === 'stripe',
      refundsViaApi: true,
      merchantOfRecord: false,
    },
    createCheckout: vi.fn(async () => {
      noTransaction()
      return { url: 'https://mock.test/checkout', providerRef: `order-${ws}` }
    }),
    cancelSubscription: vi.fn(async () => {
      noTransaction()
      remote = { ...remote, cancelAtPeriodEnd: true }
    }),
    resumeSubscription: vi.fn(async () => {
      noTransaction()
      remote = { ...remote, status: 'active', cancelAtPeriodEnd: false }
    }),
    getSubscription: vi.fn(async () => {
      noTransaction()
      return remote
    }),
    changePlan: vi.fn(async (_sub, price, options) => {
      noTransaction()
      if (!options.atPeriodEnd) remote = { ...remote, providerPriceId: price.providerPriceId }
    }),
    getPortalUrl: vi.fn(async () => {
      noTransaction()
      return 'https://mock.test/portal'
    }),
    ...(provider === 'stripe'
      ? {
          // 远端每次都给新编号（最坏情况）：本地只能落下一个，结账都用库里那个
          ensureCustomer: vi.fn(async () => {
            noTransaction()
            return `cus_${crypto.randomUUID()}`
          }),
        }
      : {}),
    ...(provider === 'paypal'
      ? {
          confirmCheckout: vi.fn(async () => {
            noTransaction()
          }),
        }
      : {}),
  } as unknown as PaymentProvider
}
beforeEach(async () => {
  extraPlans = []
  ws = id()
  uid = id()
  pid = id()
  sp = id()
  pp = id()
  sid = id()
  await db.insert(user).values({ id: uid, name: 'Owner', email: `${uid}@test.example` })
  await db.insert(organization).values({ id: ws, name: 'Service tests', slug: ws })
  await db.insert(member).values({ id: id(), userId: uid, organizationId: ws, role: 'owner' })
  await db.insert(plan).values({
    id: pid,
    key: pid,
    name: 'Pro',
    type: 'subscription',
    credits: 10,
    sort: 10,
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
  await db.insert(planPrice).values([
    {
      id: sp,
      planId: pid,
      provider: 'stripe',
      providerPriceId: `price_${sp}`,
      interval: 'month',
      amount: 1000,
      currency: 'USD',
    },
    {
      id: pp,
      planId: pid,
      provider: 'paypal',
      providerPriceId: `P-${pp}`,
      interval: 'month',
      amount: 1000,
      currency: 'USD',
    },
  ])
  remote = {
    providerSubscriptionId: `sub_${sid}`,
    providerPriceId: `price_${sp}`,
    providerCustomerId: `cus_${ws}`,
    status: 'active',
    remoteStatus: 'active',
    currentPeriodStart: new Date('2026-10-01'),
    currentPeriodEnd: new Date('2030-11-01'),
    cancelAtPeriodEnd: false,
    canceledAt: null,
    trialEnd: null,
    pastDueSince: null,
    metadata: { workspaceId: ws, userId: uid, planPriceId: sp },
    raw: {},
  }
  ctx = {
    db,
    providers: { stripe: mockProvider('stripe'), paypal: mockProvider('paypal') },
    enabledProviders: ['stripe', 'paypal'],
  }
  const original = db.transaction.bind(db)
  vi.spyOn(db, 'transaction').mockImplementation((callback, config) =>
    original((tx) => inTransaction.run(true, () => callback(tx)), config),
  )
})
afterEach(async () => {
  vi.restoreAllMocks()
  await db.delete(creditLedger).where(eq(creditLedger.workspaceId, ws))
  await db.delete(creditGrant).where(eq(creditGrant.workspaceId, ws))
  await db.delete(payment).where(eq(payment.workspaceId, ws))
  await db.delete(purchase).where(eq(purchase.workspaceId, ws))
  await db.delete(subscription).where(eq(subscription.workspaceId, ws))
  await db.delete(billingCustomer).where(eq(billingCustomer.workspaceId, ws))
  await db.delete(member).where(eq(member.organizationId, ws))
  await migrator.delete(auditLog).where(eq(auditLog.workspaceId, ws))
  await db.delete(organization).where(eq(organization.id, ws))
  await db.delete(user).where(eq(user.id, uid))
  await db.delete(planPrice).where(inArray(planPrice.planId, [pid, ...extraPlans]))
  await db.delete(plan).where(inArray(plan.id, [pid, ...extraPlans]))
})
afterAll(async () => {
  await migrator.$client.end()
  await db.$client.end()
})
async function seedSub(provider: 'stripe' | 'paypal' = 'stripe') {
  await db.insert(subscription).values({
    id: sid,
    workspaceId: ws,
    planId: pid,
    planPriceId: provider === 'stripe' ? sp : pp,
    provider,
    providerSubscriptionId: remote.providerSubscriptionId,
    status: 'active',
    lastEventAt: new Date('2026-10-01'),
    currentPeriodStart: remote.currentPeriodStart,
    currentPeriodEnd: remote.currentPeriodEnd,
  })
}
const subs = () => db.select().from(subscription).where(eq(subscription.workspaceId, ws))

describe('trusted billing services on PostgreSQL', () => {
  it('Stripe tier rank upgrades immediately and downgrades at period end without additional credits', async () => {
    await seedSub()
    const team = id(),
      teamPrice = id()
    extraPlans.push(team)
    const [base] = await db.select().from(plan).where(eq(plan.id, pid))
    if (!base) throw new Error('Missing plan')
    await db
      .insert(plan)
      .values({ ...base, id: team, key: team, name: 'Team', sort: 20, credits: 30 })
    await db.insert(planPrice).values({
      id: teamPrice,
      planId: team,
      provider: 'stripe',
      providerPriceId: `price_${teamPrice}`,
      interval: 'month',
      amount: 2000,
      currency: 'USD',
    })
    expect(await changePlan(ctx, { ...subInput(), planPriceId: teamPrice })).toEqual({
      status: 'changed',
    })
    expect((await subs())[0]?.planId).toBe(team)
    expect(await changePlan(ctx, { ...subInput(), planPriceId: sp })).toEqual({
      status: 'scheduled',
    })
    expect((await subs())[0]?.planId).toBe(team)
    expect(await db.select().from(creditGrant).where(eq(creditGrant.workspaceId, ws))).toEqual([])
  })

  it('overlapping canceled and renewing subscriptions retain highest entitlement and each payment grants exactly once', async () => {
    await seedSub('paypal')
    await cancelSubscription(ctx, subInput())
    const team = id(),
      teamPrice = id(),
      newSub = id()
    extraPlans.push(team)
    const [base] = await db.select().from(plan).where(eq(plan.id, pid))
    if (!base) throw new Error('Missing plan')
    await db
      .insert(plan)
      .values({ ...base, id: team, key: team, name: 'Team', sort: 20, credits: 30 })
    await db.insert(planPrice).values({
      id: teamPrice,
      planId: team,
      provider: 'stripe',
      providerPriceId: `price_${teamPrice}`,
      interval: 'month',
      amount: 2000,
      currency: 'USD',
    })
    await db.insert(subscription).values({
      id: newSub,
      workspaceId: ws,
      planId: team,
      planPriceId: teamPrice,
      provider: 'stripe',
      providerSubscriptionId: `sub_${newSub}`,
      status: 'active',
      currentPeriodStart: remote.currentPeriodStart,
      currentPeriodEnd: remote.currentPeriodEnd,
      lastEventAt: new Date('2026-10-01'),
    })
    const events: NormalizedEvent[] = [
      {
        provider: 'paypal',
        type: 'payment.succeeded',
        occurredAt: new Date(),
        raw: {},
        payment: {
          providerPaymentId: id(),
          kind: 'initial',
          providerSubscriptionId: remote.providerSubscriptionId,
          providerPriceId: `P-${pp}`,
          providerCustomerId: null,
          amount: 1000,
          currency: 'USD',
          paidAt: new Date(),
          refundedAmount: null,
          status: 'succeeded',
          metadata: null,
          raw: {},
          period: { start: new Date('2026-10-01'), end: new Date('2030-11-01') },
        },
      },
      {
        provider: 'stripe',
        type: 'payment.succeeded',
        occurredAt: new Date(),
        raw: {},
        payment: {
          providerPaymentId: id(),
          kind: 'initial',
          providerSubscriptionId: `sub_${newSub}`,
          providerPriceId: `price_${teamPrice}`,
          providerCustomerId: null,
          amount: 2000,
          currency: 'USD',
          paidAt: new Date(),
          refundedAmount: null,
          status: 'succeeded',
          metadata: null,
          raw: {},
          period: { start: new Date('2026-10-01'), end: new Date('2030-11-01') },
        },
      },
    ]
    const prepared = await prepareBillingEvents(events, db, ctx.providers)
    for (let replay = 0; replay < 2; replay++)
      await db.transaction(async (tx) => {
        for (const event of events) await applyBillingEvent(tx, event, prepared)
      })
    expect((await getEntitlements(db, ws)).key).toBe(team)
    const grants = await db.select().from(creditGrant).where(eq(creditGrant.workspaceId, ws))
    expect(grants).toHaveLength(2)
    expect(grants.map((g) => g.amount).sort((a, b) => a - b)).toEqual([10, 30])
    expect(await subs()).toHaveLength(2)
  })

  it('同一空间两个 Stripe 客户：积分包（客户 A）与订阅（客户 B）依次入账都到账，默认客户仍为 A，订阅门户打开 B', async () => {
    const now = new Date()
    remote = {
      ...remote,
      providerCustomerId: 'cus_B',
      currentPeriodStart: now,
      currentPeriodEnd: new Date(now.getTime() + 30 * 86_400_000),
    }
    const pack = id(),
      packPrice = id()
    extraPlans.push(pack)
    await db.insert(plan).values({
      id: pack,
      key: pack,
      name: 'Extra credits',
      type: 'credit_pack',
      credits: 100,
      creditExpiryDays: null,
      sort: 100,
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
      id: packPrice,
      planId: pack,
      provider: 'stripe',
      providerPriceId: `price_${packPrice}`,
      interval: null,
      amount: 500,
      currency: 'USD',
    })
    const orderId = `cs_${id()}`
    const stripe = ctx.providers.stripe as PaymentProvider
    stripe.getOrder = vi.fn(
      async (providerOrderId: string): Promise<OrderSnapshot> => ({
        providerOrderId,
        providerCustomerId: 'cus_A',
        providerPriceId: `price_${packPrice}`,
        status: 'paid',
        amount: 500,
        currency: 'USD',
        metadata: { workspaceId: ws, userId: uid, planPriceId: packPrice },
        raw: {},
      }),
    )
    const packPayment: NormalizedEvent = {
      provider: 'stripe',
      type: 'payment.succeeded',
      occurredAt: now,
      raw: {},
      payment: {
        providerPaymentId: `pi_${id()}`,
        providerOrderId: orderId,
        providerPriceId: `price_${packPrice}`,
        kind: 'one_time',
        period: null,
        providerCustomerId: 'cus_A',
        amount: 500,
        currency: 'USD',
        paidAt: now,
        refundedAmount: null,
        status: 'succeeded',
        metadata: null,
        raw: {},
      },
    }
    const subscribed: NormalizedEvent = {
      provider: 'stripe',
      type: 'checkout.completed',
      occurredAt: now,
      raw: {},
      providerCheckoutId: `cs_${id()}`,
      providerCustomerId: 'cus_B',
      metadata: { workspaceId: ws, userId: uid, planPriceId: sp },
      mode: 'subscription',
      providerSubscriptionId: remote.providerSubscriptionId,
    }
    const initial: NormalizedEvent = {
      provider: 'stripe',
      type: 'payment.succeeded',
      occurredAt: now,
      raw: {},
      payment: {
        providerPaymentId: `pi_${id()}`,
        providerSubscriptionId: remote.providerSubscriptionId,
        providerPriceId: `price_${sp}`,
        kind: 'initial',
        period: { start: remote.currentPeriodStart as Date, end: remote.currentPeriodEnd as Date },
        providerCustomerId: 'cus_B',
        amount: 1000,
        currency: 'USD',
        paidAt: now,
        refundedAmount: null,
        status: 'succeeded',
        metadata: null,
        raw: {},
      },
    }
    for (const event of [packPayment, subscribed, initial]) {
      const prepared = await prepareBillingEvents([event], db, ctx.providers)
      await db.transaction((tx) => applyBillingEvent(tx, event, prepared))
    }
    expect(await db.select().from(payment).where(eq(payment.workspaceId, ws))).toHaveLength(2)
    const grants = await db.select().from(creditGrant).where(eq(creditGrant.workspaceId, ws))
    expect(grants.map((g) => g.amount).sort((a, b) => a - b)).toEqual([10, 100])
    expect(
      await db.select().from(billingCustomer).where(eq(billingCustomer.workspaceId, ws)),
    ).toEqual([expect.objectContaining({ providerCustomerId: 'cus_A' })])
    const [sub] = await subs()
    expect(sub?.providerSubscriptionId).toBe(remote.providerSubscriptionId)
    await getPortalUrl(ctx, {
      ...actor(),
      subscriptionId: sub?.id as string,
      returnUrl: 'https://example.test/billing',
    })
    expect(stripe.getPortalUrl).toHaveBeenCalledWith('cus_B', 'https://example.test/billing')
  })
  it('Stripe subscription and credit-pack payments coexist without cancellation or duplicate grants', async () => {
    const now = new Date()
    remote = {
      ...remote,
      currentPeriodStart: now,
      currentPeriodEnd: new Date(now.getTime() + 30 * 86_400_000),
    }
    await seedSub()
    const initial: NormalizedEvent = {
      provider: 'stripe',
      type: 'payment.succeeded',
      occurredAt: now,
      raw: {},
      payment: {
        providerPaymentId: `pi_${id()}`,
        providerSubscriptionId: remote.providerSubscriptionId,
        providerPriceId: `price_${sp}`,
        kind: 'initial',
        period: { start: remote.currentPeriodStart as Date, end: remote.currentPeriodEnd as Date },
        providerCustomerId: `cus_${ws}`,
        amount: 1000,
        currency: 'USD',
        paidAt: now,
        refundedAmount: null,
        status: 'succeeded',
        metadata: null,
        raw: {},
      },
    }
    const preparedInitial = await prepareBillingEvents([initial], db, ctx.providers)
    await db.transaction((tx) => applyBillingEvent(tx, initial, preparedInitial))
    const before = await getEntitlements(db, ws)
    const pack = id(),
      packPrice = id()
    extraPlans.push(pack)
    await db.insert(plan).values({
      id: pack,
      key: pack,
      name: 'Extra credits',
      type: 'credit_pack',
      credits: 100,
      creditExpiryDays: null,
      sort: 100,
      // 积分包即便包含更高的权益配置，也不应覆盖当前订阅权益。
      features: { ...before.features, storageGb: 999 },
    })
    await db.insert(planPrice).values({
      id: packPrice,
      planId: pack,
      provider: 'stripe',
      providerPriceId: `price_${packPrice}`,
      interval: null,
      amount: 500,
      currency: 'USD',
    })
    const result = await createCheckout(ctx, { ...checkout(), planPriceId: packPrice })
    expect(ctx.providers.stripe?.createCheckout).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: 'one_time',
        price: expect.objectContaining({ id: packPrice }),
      }),
    )
    const packPayment: NormalizedEvent = {
      provider: 'stripe',
      type: 'payment.succeeded',
      occurredAt: now,
      raw: {},
      payment: {
        providerPaymentId: `pi_${id()}`,
        providerOrderId: result.providerRef,
        providerPriceId: `price_${packPrice}`,
        kind: 'one_time',
        period: null,
        providerCustomerId: `cus_${ws}`,
        amount: 500,
        currency: 'USD',
        paidAt: now,
        refundedAmount: null,
        status: 'succeeded',
        metadata: null,
        raw: {},
      },
    }
    const stripe = ctx.providers.stripe as PaymentProvider
    stripe.getOrder = vi.fn(async (providerOrderId: string): Promise<OrderSnapshot> => {
      noTransaction()
      return {
        providerOrderId,
        providerCustomerId: `cus_${ws}`,
        providerPriceId: `price_${packPrice}`,
        status: 'paid',
        amount: 500,
        currency: 'USD',
        metadata: { workspaceId: ws, userId: uid, planPriceId: packPrice },
        raw: {},
      }
    })
    const preparedPack = await prepareBillingEvents([packPayment], db, ctx.providers)
    for (let replay = 0; replay < 2; replay++) {
      await db.transaction(async (tx) => {
        await applyBillingEvent(tx, initial, preparedInitial)
        await applyBillingEvent(tx, packPayment, preparedPack)
      })
    }
    expect(ctx.providers.stripe?.cancelSubscription).not.toHaveBeenCalled()
    expect(await subs()).toMatchObject([{ id: sid, status: 'active', cancelAtPeriodEnd: false }])
    expect(await getEntitlements(db, ws)).toEqual(before)
    const grants = await db.select().from(creditGrant).where(eq(creditGrant.workspaceId, ws))
    expect(grants).toHaveLength(2)
    expect(grants.find((g) => g.source === 'subscription')).toMatchObject({
      amount: 10,
      remaining: 10,
    })
    expect(grants.find((g) => g.source === 'purchase')).toMatchObject({
      amount: 100,
      remaining: 100,
      expiresAt: null,
    })
    expect(await db.select().from(payment).where(eq(payment.workspaceId, ws))).toHaveLength(2)
    expect(await getCreditBalance(db, ws)).toEqual({ available: 110, held: 0, debt: 0 })
    expect(await reconcileWorkspaceCredits(db, ws)).toMatchObject({
      consistent: true,
      difference: 0,
    })
  })

  it('入账前连续两次结账：结账前先建并记下同一个 Stripe 客户，两次结账都用它', async () => {
    await db
      .update(plan)
      .set({ type: 'credit_pack', creditExpiryDays: 365 })
      .where(eq(plan.id, pid))
    await db.update(planPrice).set({ interval: null }).where(eq(planPrice.id, sp))
    const stripe = ctx.providers.stripe as PaymentProvider
    await createCheckout(ctx, checkout())
    await createCheckout(ctx, checkout())
    const stored = await db
      .select()
      .from(billingCustomer)
      .where(eq(billingCustomer.workspaceId, ws))
    expect(stored).toHaveLength(1)
    const customerId = stored[0]?.providerCustomerId
    expect(customerId).toMatch(/^cus_/)
    expect(stripe.ensureCustomer).toHaveBeenCalledTimes(1)
    expect(stripe.ensureCustomer).toHaveBeenCalledWith({
      workspaceId: ws,
      email: `${uid}@test.example`,
    })
    const calls = vi.mocked(stripe.createCheckout).mock.calls
    expect(calls.map(([input]) => input.providerCustomerId)).toEqual([customerId, customerId])
  })
  it('并发两次结账（同一空间两位所有者）：确实重叠，Stripe 同键异参会拒，两笔都拿到会话、共用一个客户、库里一行', async () => {
    await db
      .update(plan)
      .set({ type: 'credit_pack', creditExpiryDays: 365 })
      .where(eq(plan.id, pid))
    await db.update(planPrice).set({ interval: null }).where(eq(planPrice.id, sp))
    const second = id()
    await db.insert(user).values({ id: second, name: 'Co-owner', email: `${second}@test.example` })
    await db.insert(member).values({ id: id(), userId: second, organizationId: ws, role: 'owner' })
    try {
      // 按 Stripe 幂等规则的离线替身：同键同参返回同一客户，同键异参 400；两次创建都到了才一起应答
      const byKey = new Map<string, { body: string; id: string }>()
      let arrived = 0
      let release: () => void = () => {}
      const bothArrived = new Promise<void>((resolve) => {
        release = resolve
      })
      const fetchFn: typeof fetch = async (input, init) => {
        const path = new URL(String(input)).pathname
        const body = String(init?.body ?? '')
        if (path === '/v1/customers') {
          if (++arrived === 2) release()
          await bothArrived
          const key = new Headers(init?.headers).get('idempotency-key') ?? ''
          const seen = byKey.get(key)
          if (seen && seen.body !== body)
            return Response.json(
              {
                error: {
                  type: 'idempotency_error',
                  message: 'Keys for idempotent requests can only be used with the same parameters',
                },
              },
              { status: 400 },
            )
          const customerId = seen?.id ?? `cus_${byKey.size + 1}`
          byKey.set(key, { body, id: customerId })
          return Response.json({ id: customerId, object: 'customer', email: null })
        }
        if (/^\/v1\/customers\/cus_\d+$/.test(path))
          return Response.json({ id: path.split('/').at(-1), object: 'customer' })
        throw new Error(`Unexpected offline request: ${path}`)
      }
      const real = createStripeOperations(createStripeClient('sk_test_offline_only', fetchFn))
      const stripe = ctx.providers.stripe as PaymentProvider
      vi.mocked(
        stripe.ensureCustomer as NonNullable<PaymentProvider['ensureCustomer']>,
      ).mockImplementation(async (input) => {
        noTransaction()
        return real.ensureCustomer(input)
      })
      await Promise.all([
        createCheckout(ctx, checkout()),
        createCheckout(ctx, { ...checkout(), userId: second }),
      ])
      expect(arrived).toBe(2)
      const stored = await db
        .select()
        .from(billingCustomer)
        .where(eq(billingCustomer.workspaceId, ws))
      expect(stored).toEqual([expect.objectContaining({ providerCustomerId: 'cus_1' })])
      const calls = vi.mocked(stripe.createCheckout).mock.calls
      expect(calls.map(([input]) => input.providerCustomerId)).toEqual(['cus_1', 'cus_1'])
    } finally {
      await db.delete(member).where(eq(member.userId, second))
      await db.delete(user).where(eq(user.id, second))
    }
  })
  it('记库时本地已有别的客户（另一笔先落库）：以库里为准，结账用库里那个', async () => {
    const stripe = ctx.providers.stripe as PaymentProvider
    vi.mocked(
      stripe.ensureCustomer as NonNullable<PaymentProvider['ensureCustomer']>,
    ).mockImplementationOnce(async () => {
      noTransaction()
      // 远端建完、记库前，另一笔结账先把它的客户落了库
      await db
        .insert(billingCustomer)
        .values({ workspaceId: ws, provider: 'stripe', providerCustomerId: 'cus_first' })
      return 'cus_late'
    })
    await createCheckout(ctx, checkout())
    expect(vi.mocked(stripe.createCheckout).mock.calls[0]?.[0].providerCustomerId).toBe('cus_first')
    expect(
      await db.select().from(billingCustomer).where(eq(billingCustomer.workspaceId, ws)),
    ).toEqual([expect.objectContaining({ providerCustomerId: 'cus_first' })])
  })
  it('空间已记下 Stripe 客户：不再建，直接用；PayPal 不建客户', async () => {
    await db
      .insert(billingCustomer)
      .values({ workspaceId: ws, provider: 'stripe', providerCustomerId: 'cus_existing' })
    const stripe = ctx.providers.stripe as PaymentProvider
    await createCheckout(ctx, checkout())
    expect(stripe.ensureCustomer).not.toHaveBeenCalled()
    expect(vi.mocked(stripe.createCheckout).mock.calls[0]?.[0].providerCustomerId).toBe(
      'cus_existing',
    )
    await createCheckout(ctx, checkout('paypal'))
    expect(
      vi.mocked((ctx.providers.paypal as PaymentProvider).createCheckout).mock.calls[0]?.[0],
    ).not.toHaveProperty('providerCustomerId')
  })
  it('rejects same-provider renewing checkout and requires explicit expected-old switch confirmation', async () => {
    await seedSub()
    await expect(createCheckout(ctx, checkout())).rejects.toMatchObject({
      code: 'BILLING_USE_CHANGE_PLAN',
    })
    await expect(createCheckout(ctx, checkout('paypal'))).rejects.toMatchObject({
      code: 'BILLING_SWITCH_CONFIRMATION_REQUIRED',
    })
    await expect(
      createCheckout(ctx, {
        ...checkout('paypal'),
        confirmSwitch: true,
        expectedOldSubscriptionId: id(),
      }),
    ).rejects.toMatchObject({ code: 'BILLING_SWITCH_CONFIRMATION_REQUIRED' })
    expect(ctx.providers.stripe?.cancelSubscription).not.toHaveBeenCalled()
    expect(ctx.providers.paypal?.createCheckout).not.toHaveBeenCalled()
  })
  it('failed old cancellation prevents checkout; success persists cancellation before remote checkout', async () => {
    await seedSub()
    const stripe = ctx.providers.stripe as PaymentProvider
    vi.mocked(stripe.cancelSubscription).mockRejectedValueOnce(new Error('cancel failed'))
    const input = { ...checkout('paypal'), confirmSwitch: true, expectedOldSubscriptionId: sid }
    await expect(createCheckout(ctx, input)).rejects.toThrow('cancel failed')
    expect((await subs())[0]?.cancelAtPeriodEnd).toBe(false)
    expect(ctx.providers.paypal?.createCheckout).not.toHaveBeenCalled()
    vi.mocked((ctx.providers.paypal as PaymentProvider).createCheckout).mockImplementationOnce(
      async (request) => {
        noTransaction()
        expect((await subs())[0]?.cancelAtPeriodEnd).toBe(true)
        expect(request.customerEmail).toBe(`${uid}@test.example`)
        expect(request.idempotencyKey).toBe(`checkout:${ws}:${input.idempotencyKey}`)
        return { url: 'https://mock.test', providerRef: id() }
      },
    )
    await createCheckout(ctx, input)
  })
  it('checks database membership, banned accounts, deleted workspaces, enabled providers and synced USD prices before effects', async () => {
    await db.update(member).set({ role: 'member' }).where(eq(member.organizationId, ws))
    await expect(createCheckout(ctx, checkout())).rejects.toMatchObject({ status: 403 })
    await db.update(member).set({ role: 'owner' }).where(eq(member.organizationId, ws))
    await db.update(user).set({ banned: true }).where(eq(user.id, uid))
    await expect(createCheckout(ctx, checkout())).rejects.toMatchObject({ status: 403 })
    await db.update(user).set({ banned: false }).where(eq(user.id, uid))
    await db.update(organization).set({ deletedAt: new Date() }).where(eq(organization.id, ws))
    await expect(createCheckout(ctx, checkout())).rejects.toMatchObject({ status: 403 })
    await db.update(organization).set({ deletedAt: null }).where(eq(organization.id, ws))
    await expect(
      createCheckout({ ...ctx, enabledProviders: ['paypal'] }, checkout()),
    ).rejects.toMatchObject({ code: 'BILLING_PROVIDER_DISABLED' })
    await db
      .update(planPrice)
      .set({ providerPriceId: 'unsynced:fixture' })
      .where(eq(planPrice.id, sp))
    await expect(createCheckout(ctx, checkout())).rejects.toMatchObject({
      code: 'BILLING_PRICE_UNAVAILABLE',
    })
    await db
      .update(planPrice)
      .set({ providerPriceId: `price_${sp}`, currency: 'EUR' })
      .where(eq(planPrice.id, sp))
    await expect(createCheckout(ctx, checkout())).rejects.toMatchObject({
      code: 'BILLING_PRICE_UNAVAILABLE',
    })
    expect(ctx.providers.stripe?.createCheckout).not.toHaveBeenCalled()
  })
  it('PayPal suspension preserves paid period and rejects resume before remote calls when another subscription renews', async () => {
    await seedSub('paypal')
    remote = { ...remote, providerPriceId: `P-${pp}`, status: 'paused', remoteStatus: 'SUSPENDED' }
    await db
      .update(subscription)
      .set({ reconcileCancelRequestedAt: new Date() })
      .where(eq(subscription.id, sid))
    await cancelSubscription(ctx, subInput())
    expect((await subs())[0]).toMatchObject({
      status: 'canceled',
      cancelAtPeriodEnd: true,
      // 用户重新取消，以前每日对账的取消记录不再挡它
      reconcileCancelRequestedAt: null,
      currentPeriodEnd: remote.currentPeriodEnd,
    })
    const old = sid
    sid = id()
    await seedSub()
    await expect(
      resumeSubscription(ctx, { ...actor(), subscriptionId: old }),
    ).rejects.toMatchObject({ code: 'BILLING_RENEWING_SUBSCRIPTION_EXISTS' })
    expect(ctx.providers.paypal?.resumeSubscription).not.toHaveBeenCalled()
  })
  it('PayPal resume moves the period to the next billing date', async () => {
    await seedSub('paypal')
    remote = { ...remote, providerPriceId: `P-${pp}` }
    await cancelSubscription(ctx, subInput())
    const before = (await subs())[0]?.currentPeriodEnd as Date
    const next = new Date(before.getTime() + 30 * 86_400_000)
    // 暂停期间没有新付款，下次扣款日已往后移；恢复后按平台的下次扣款日走
    remote = { ...remote, currentPeriodEnd: next }
    await resumeSubscription(ctx, subInput())
    expect((await subs())[0]).toMatchObject({
      status: 'active',
      cancelAtPeriodEnd: false,
      currentPeriodEnd: next,
    })
  })
  it('Stripe cancel/resume persist normalized snapshots and portal uses the subscription customer', async () => {
    await seedSub()
    await cancelSubscription(ctx, subInput())
    expect((await subs())[0]?.cancelAtPeriodEnd).toBe(true)
    await resumeSubscription(ctx, subInput())
    expect((await subs())[0]?.cancelAtPeriodEnd).toBe(false)
    await db
      .insert(billingCustomer)
      .values({ workspaceId: ws, provider: 'stripe', providerCustomerId: 'cus_owned' })
    expect(
      await getPortalUrl(ctx, { ...subInput(), returnUrl: 'https://example.test/billing' }),
    ).toBe('https://mock.test/portal')
    // 门户打开订阅在 Stripe 上实际所属的客户（替身里是 cus_<ws>），不是空间默认客户
    expect(ctx.providers.stripe?.getPortalUrl).toHaveBeenCalledWith(
      `cus_${ws}`,
      'https://example.test/billing',
    )
  })
  it('门户：订阅挂在空间的第二个客户上时打开该客户；该客户记在别的空间名下时拒绝；平台没给客户时回落到空间默认客户', async () => {
    await seedSub()
    await db
      .insert(billingCustomer)
      .values({ workspaceId: ws, provider: 'stripe', providerCustomerId: 'cus_first' })
    remote = { ...remote, providerCustomerId: 'cus_second' }
    const open = () =>
      getPortalUrl(ctx, { ...subInput(), returnUrl: 'https://example.test/billing' })
    await open()
    expect(ctx.providers.stripe?.getPortalUrl).toHaveBeenLastCalledWith(
      'cus_second',
      'https://example.test/billing',
    )
    remote = { ...remote, providerCustomerId: null }
    await open()
    expect(ctx.providers.stripe?.getPortalUrl).toHaveBeenLastCalledWith(
      'cus_first',
      'https://example.test/billing',
    )
    const elsewhere = id()
    await db.insert(organization).values({ id: elsewhere, name: 'Elsewhere', slug: elsewhere })
    try {
      await db
        .insert(billingCustomer)
        .values({ workspaceId: elsewhere, provider: 'stripe', providerCustomerId: 'cus_foreign' })
      remote = { ...remote, providerCustomerId: 'cus_foreign' }
      await expect(open()).rejects.toMatchObject({ status: 404 })
      expect(ctx.providers.stripe?.getPortalUrl).toHaveBeenCalledTimes(2)
    } finally {
      await db.delete(billingCustomer).where(eq(billingCustomer.workspaceId, elsewhere))
      await db.delete(organization).where(eq(organization.id, elsewhere))
    }
  })
  it('Stripe interval changes schedule at period end in both directions without immediate invoicing or grants', async () => {
    await seedSub()
    const year = id()
    await db.insert(planPrice).values({
      id: year,
      planId: pid,
      provider: 'stripe',
      providerPriceId: `price_${year}`,
      interval: 'year',
      amount: 10000,
      currency: 'USD',
    })
    // 月付切换年付：不立即开票，当前月付周期照常到期
    expect(await changePlan(ctx, { ...subInput(), planPriceId: year })).toEqual({
      status: 'scheduled',
    })
    expect(ctx.providers.stripe?.changePlan).toHaveBeenLastCalledWith(
      remote.providerSubscriptionId,
      expect.objectContaining({ id: year }),
      { atPeriodEnd: true },
    )
    expect((await subs())[0]?.planPriceId).toBe(sp)
    expect(await db.select().from(creditGrant).where(eq(creditGrant.workspaceId, ws))).toEqual([])
    // 周期结束时 Stripe 按计划切换为年付，订阅更新通知把本地价格切到年付
    const periodEnd = remote.currentPeriodEnd as Date
    remote = {
      ...remote,
      providerPriceId: `price_${year}`,
      currentPeriodStart: periodEnd,
      currentPeriodEnd: new Date(periodEnd.getTime() + 365 * 86_400_000),
      metadata: { workspaceId: ws, userId: uid, planPriceId: year },
    }
    const switched: NormalizedEvent = {
      provider: 'stripe',
      type: 'subscription.updated',
      subscription: remote,
      occurredAt: periodEnd,
      raw: {},
    }
    const prepared = await prepareBillingEvents([switched], db, ctx.providers)
    await db.transaction((tx) => applyBillingEvent(tx, switched, prepared))
    expect((await subs())[0]).toMatchObject({ planPriceId: year, currentPeriodStart: periodEnd })
    // 年付切回月付同样在周期结束时生效
    expect(await changePlan(ctx, { ...subInput(), planPriceId: sp })).toEqual({
      status: 'scheduled',
    })
    expect(ctx.providers.stripe?.changePlan).toHaveBeenLastCalledWith(
      remote.providerSubscriptionId,
      expect.objectContaining({ id: sp }),
      { atPeriodEnd: true },
    )
    expect((await subs())[0]?.planPriceId).toBe(year)
  })
  it('Stripe same-interval upgrade across tiers still changes immediately', async () => {
    await seedSub()
    const team = id(),
      teamYear = id(),
      proYear = id()
    extraPlans.push(team)
    const [base] = await db.select().from(plan).where(eq(plan.id, pid))
    if (!base) throw new Error('Missing plan')
    await db
      .insert(plan)
      .values({ ...base, id: team, key: team, name: 'Team', sort: 20, credits: 30 })
    await db.insert(planPrice).values([
      {
        id: proYear,
        planId: pid,
        provider: 'stripe',
        providerPriceId: `price_${proYear}`,
        interval: 'year',
        amount: 10000,
        currency: 'USD',
      },
      {
        id: teamYear,
        planId: team,
        provider: 'stripe',
        providerPriceId: `price_${teamYear}`,
        interval: 'year',
        amount: 20000,
        currency: 'USD',
      },
    ])
    // 月付 Pro 升到年付 Team：周期不同，即便档位更高也在周期末生效
    expect(await changePlan(ctx, { ...subInput(), planPriceId: teamYear })).toEqual({
      status: 'scheduled',
    })
    await db.update(subscription).set({ planPriceId: proYear }).where(eq(subscription.id, sid))
    remote = { ...remote, providerPriceId: `price_${proYear}` }
    // 年付 Pro 升到年付 Team：同周期升级立即生效
    expect(await changePlan(ctx, { ...subInput(), planPriceId: teamYear })).toEqual({
      status: 'changed',
    })
    expect(ctx.providers.stripe?.changePlan).toHaveBeenLastCalledWith(
      remote.providerSubscriptionId,
      expect.objectContaining({ id: teamYear }),
      { atPeriodEnd: false },
    )
    expect((await subs())[0]).toMatchObject({ planId: team, planPriceId: teamYear })
  })
  it('persisted Stripe snapshots keep the first past_due time', async () => {
    await seedSub()
    const since = new Date('2030-01-02T00:00:00Z')
    await db
      .update(subscription)
      .set({ status: 'past_due', pastDueSince: since })
      .where(eq(subscription.id, sid))
    remote = { ...remote, status: 'past_due', remoteStatus: 'past_due', pastDueSince: null }
    await cancelSubscription(ctx, subInput())
    expect((await subs())[0]).toMatchObject({
      status: 'past_due',
      cancelAtPeriodEnd: true,
      pastDueSince: since,
    })
  })
  it('PayPal changes return explicit new-checkout confirmation and capture only advances an owned purchase', async () => {
    await seedSub('paypal')
    expect(await changePlan(ctx, { ...subInput(), planPriceId: pp })).toMatchObject({
      status: 'checkout_required',
      expectedOldSubscriptionId: sid,
    })
    await db
      .update(plan)
      .set({ type: 'credit_pack' })
      .where(inArray(plan.id, [pid, ...extraPlans]))
    await db.update(planPrice).set({ interval: null }).where(eq(planPrice.id, pp))
    const result = await createCheckout(ctx, checkout('paypal'))
    await expect(
      confirmCheckout(ctx, { ...actor(), provider: 'paypal', providerRef: 'not-owned' }),
    ).rejects.toMatchObject({ code: 'BILLING_PURCHASE_NOT_FOUND' })
    await confirmCheckout(ctx, { ...actor(), provider: 'paypal', providerRef: result.providerRef })
    expect(ctx.providers.paypal?.confirmCheckout).toHaveBeenCalledTimes(1)
    expect(await db.select().from(creditGrant).where(eq(creditGrant.workspaceId, ws))).toEqual([])
    expect((await db.select().from(purchase).where(eq(purchase.workspaceId, ws)))[0]?.status).toBe(
      'pending',
    )
    const paid: NormalizedEvent = {
      provider: 'paypal',
      type: 'payment.succeeded',
      occurredAt: new Date(),
      raw: {},
      payment: {
        providerPaymentId: id(),
        providerOrderId: result.providerRef,
        providerPriceId: `P-${pp}`,
        kind: 'one_time',
        period: null,
        providerCustomerId: null,
        amount: 1000,
        currency: 'USD',
        paidAt: new Date(),
        refundedAmount: null,
        status: 'succeeded',
        metadata: null,
        raw: {},
      },
    }
    const prepared = await prepareBillingEvents([paid], db, ctx.providers)
    await db.transaction((tx) => applyBillingEvent(tx, paid, prepared))
    await confirmCheckout(ctx, { ...actor(), provider: 'paypal', providerRef: result.providerRef })
    await db.transaction((tx) => applyBillingEvent(tx, paid, prepared))
    expect(ctx.providers.paypal?.confirmCheckout).toHaveBeenCalledTimes(1)
    expect(await db.select().from(creditGrant).where(eq(creditGrant.workspaceId, ws))).toHaveLength(
      1,
    )
  })
})

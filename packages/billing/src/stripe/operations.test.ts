import type { PlanPrice } from '@saas/db/schema'
import Stripe from 'stripe'
import { describe, expect, it } from 'vitest'
import {
  CatalogMappingConflictError,
  CatalogSyncStepError,
  type CheckoutInput,
  type PlanSyncInput,
  type RefundInput,
} from '../provider.ts'
import { createPaymentRuntime } from '../runtime.ts'
import { createStripeClient, STRIPE_API_VERSION } from './client.ts'
import { guardRequests } from './fixtures/guard-requests.ts'
import { parseStripeMetadata } from './metadata.ts'
import {
  createStripeOperations,
  effectiveStatementPrefix,
  subscriptionStatementDescriptor,
} from './operations.ts'

const workspaceId = '019a0000-0000-7000-8000-000000000001'
const userId = '019a0000-0000-7000-8000-000000000002'
const planId = '019a0000-0000-7000-8000-000000000003'
const secondPlanId = '019a0000-0000-7000-8000-000000000009'
const planPriceId = '019a0000-0000-7000-8000-000000000004'
const nextPriceId = '019a0000-0000-7000-8000-000000000005'
const metadata = { workspaceId, userId, planPriceId }
const price: PlanPrice = {
  id: planPriceId,
  planId,
  provider: 'stripe',
  providerPriceId: 'price_current',
  interval: 'month',
  amount: 2000,
  currency: 'usd',
  active: true,
  createdAt: new Date(0),
  updatedAt: new Date(0),
}
const checkout: CheckoutInput = {
  workspaceId,
  userId,
  price,
  mode: 'subscription',
  customerEmail: 'buyer@example.com',
  successUrl: 'https://app.example/success',
  cancelUrl: 'https://app.example/cancel',
  idempotencyKey: 'checkout-request-1',
}
const targetPrice = { ...price, id: nextPriceId, providerPriceId: 'price_next' }
const subscription = {
  id: 'sub_test',
  object: 'subscription',
  schedule: null,
  metadata,
  cancel_at_period_end: false,
  pending_update: null,
  trial_end: null,
  discounts: ['di_test'],
  default_tax_rates: [{ id: 'txr_test' }],
  items: {
    has_more: false,
    data: [
      {
        id: 'si_test',
        price: { id: 'price_current', recurring: { interval: 'month' } },
        quantity: 2,
        current_period_start: 1800000000,
        current_period_end: 1802592000,
      },
    ],
  },
}
const schedule = {
  id: 'sub_sched_test',
  object: 'subscription_schedule',
  metadata: {},
  current_phase: { start_date: 1800000000, end_date: 1802592000 },
  phases: [
    {
      start_date: 1800000000,
      end_date: 1802592000,
      add_invoice_items: [],
      application_fee_percent: null,
      automatic_tax: { enabled: false, liability: null },
      billing_cycle_anchor: null,
      billing_thresholds: null,
      collection_method: 'charge_automatically',
      currency: 'usd',
      default_payment_method: { id: 'pm_test' },
      default_tax_rates: [{ id: 'txr_test' }],
      description: 'Billing terms',
      discounts: [{ discount: 'di_test', coupon: null, promotion_code: null }],
      invoice_settings: {
        account_tax_ids: null,
        custom_fields: null,
        days_until_due: null,
        description: null,
        footer: 'Invoice footer',
        issuer: { type: 'self' },
      },
      on_behalf_of: null,
      transfer_data: null,
      trial_end: null,
      items: [
        {
          price: 'price_current',
          quantity: 2,
          metadata: {},
          billing_thresholds: null,
          discounts: [{ discount: 'di_item', coupon: null, promotion_code: null }],
          tax_rates: [{ id: 'txr_item' }],
        },
      ],
    },
  ],
}

interface MockReply {
  method: string
  path: string
  body: unknown
  status?: number
}

/** The SDK serializes real HTTP requests; every unexpected request fails offline. */
function mockStripe(replies: MockReply[]) {
  const requests: {
    method: string
    path: string
    headers: Headers
    body: URLSearchParams
    query: URLSearchParams
  }[] = []
  const fetchFn: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    const method = init?.method ?? 'GET'
    const reply = replies[requests.length]
    requests.push({
      method,
      path: url.pathname,
      headers: new Headers(init?.headers),
      body: new URLSearchParams(String(init?.body ?? '')),
      query: url.searchParams,
    })
    if (!reply || reply.path !== url.pathname || reply.method !== method) {
      throw new Error(`Unexpected offline request: ${method} ${url.pathname}`)
    }
    return new Response(JSON.stringify(reply.body), {
      status: reply.status ?? 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  return {
    operations: createStripeOperations(createStripeClient('sk_test_offline_only', fetchFn)),
    fetch: fetchFn,
    requests: guardRequests(requests),
    complete: () => expect(requests).toHaveLength(replies.length),
  }
}

describe('Stripe checkout and transport', () => {
  it.each(['subscription', 'one_time'] as const)(
    'sets trusted metadata on %s objects and stable request keys',
    async (mode) => {
      const mock = mockStripe([
        {
          method: 'POST',
          path: '/v1/checkout/sessions',
          body: { id: 'cs_test', url: 'https://checkout.stripe.com/offline' },
        },
      ])
      const appId = 'test-app'
      const runtime = createPaymentRuntime(
        {
          PAYMENT_MODE: 'test',
          STRIPE_SECRET_KEY: 'sk_test_offline_only',
          STRIPE_WEBHOOK_SECRET: 'whsec_offline_only',
        },
        ['stripe'],
        { appId, fetch: mock.fetch },
      )
      const provider = runtime.providers.stripe
      expect(provider).toBeDefined()
      const input = {
        ...checkout,
        mode,
        price: { ...price, interval: mode === 'one_time' ? null : price.interval },
      }
      expect(await provider?.createCheckout(input)).toEqual({
        providerRef: 'cs_test',
        url: 'https://checkout.stripe.com/offline',
      })
      const request = mock.requests[0]
      expect(request?.headers.get('stripe-version')).toBe(STRIPE_API_VERSION)
      expect(request?.headers.get('idempotency-key')).toBe(`v3:${input.idempotencyKey}`)
      expect(request?.body.get('mode')).toBe(mode === 'one_time' ? 'payment' : mode)
      expect(request?.body.get('managed_payments[enabled]')).toBe('false')
      expect(request?.body.get('adaptive_pricing[enabled]')).toBe('false')
      const dataKey = mode === 'subscription' ? 'subscription_data' : 'payment_intent_data'
      for (const [key, value] of Object.entries({ ...metadata, app: appId })) {
        expect(request?.body.get(`metadata[${key}]`)).toBe(value)
        expect(request?.body.get(`${dataKey}[metadata][${key}]`)).toBe(value)
      }
      expect(request?.body.get('line_items[0][price]')).toBe(price.providerPriceId)
      expect(request?.body.get('success_url')).toBe(input.successUrl)
      expect(request?.body.get('cancel_url')).toBe(input.cancelUrl)
      expect(request?.body.get('customer_email')).toBe(input.customerEmail)
      expect(request?.body.get('customer_creation')).toBe(mode === 'one_time' ? 'always' : null)
      mock.complete()
    },
  )

  it('uses a separate Stripe session for the new key and reuses it for a same-version retry', async () => {
    const oldKey = `checkout:${workspaceId}:checkout-intent`
    const sessions = new Map([
      [oldKey, { id: 'cs_old_version', url: 'https://checkout.stripe.com/old' }],
    ])
    const requests: Array<{ key: string | null; body: string }> = []
    const fetchFn: typeof fetch = async (input, init) => {
      expect(new URL(String(input)).pathname).toBe('/v1/checkout/sessions')
      expect(init?.method).toBe('POST')
      const key = new Headers(init?.headers).get('idempotency-key')
      requests.push({ key, body: String(init?.body) })
      if (!key) throw new Error('Missing checkout idempotency key')
      let session = sessions.get(key)
      if (!session) {
        session = { id: 'cs_new_version', url: 'https://checkout.stripe.com/new' }
        sessions.set(key, session)
      }
      return Response.json(session)
    }
    const operations = createStripeOperations(
      createStripeClient('sk_test_offline_only', fetchFn),
      'test-app',
    )
    const input = { ...checkout, idempotencyKey: oldKey }
    const first = await operations.createCheckout(input)
    expect(first.providerRef).toBe('cs_new_version')
    expect(await operations.createCheckout(input)).toEqual(first)
    expect(requests).toHaveLength(2)
    expect(requests[0]?.key).toBe(`v3:${oldKey}`)
    expect(requests[1]).toEqual(requests[0])
  })

  it('parses the same three source IDs when the Stripe object also has an app marker', () => {
    expect(parseStripeMetadata({ ...metadata, app: 'test-app' })).toEqual(metadata)
  })

  it('uses an existing customer without conflicting email or customer creation fields', async () => {
    const mock = mockStripe([
      {
        method: 'POST',
        path: '/v1/checkout/sessions',
        body: { id: 'cs_test', url: 'https://example.com' },
      },
    ])
    await mock.operations.createCheckout({ ...checkout, providerCustomerId: 'cus_test' })
    expect(mock.requests[0]?.body.get('customer')).toBe('cus_test')
    expect(mock.requests[0]?.body.has('customer_email')).toBe(false)
    expect(mock.requests[0]?.body.has('customer_creation')).toBe(false)
  })

  it('rejects invalid checkout inputs before making requests', async () => {
    const mock = mockStripe([])
    await expect(
      mock.operations.createCheckout({ ...checkout, idempotencyKey: ' ' }),
    ).rejects.toThrow('idempotency key')
    await expect(
      mock.operations.createCheckout({ ...checkout, userId: 'client-value' }),
    ).rejects.toThrow('UUIDs')
    await expect(mock.operations.createCheckout({ ...checkout, mode: 'one_time' })).rejects.toThrow(
      'interval',
    )
    expect(parseStripeMetadata({ ...metadata, workspaceId: 'not-uuid' })).toBeNull()
    expect(parseStripeMetadata(metadata)).toEqual(metadata)
    mock.complete()
  })
})

describe('结账前建 Stripe 客户', () => {
  it('创建请求只带按空间不变的参数（幂等键按空间），邮箱随后单独写到客户上', async () => {
    const created = { id: 'cus_workspace', object: 'customer', email: null }
    const mock = mockStripe([
      { method: 'POST', path: '/v1/customers', body: created },
      { method: 'POST', path: '/v1/customers/cus_workspace', body: created },
      { method: 'POST', path: '/v1/customers', body: created },
      { method: 'POST', path: '/v1/customers/cus_workspace', body: created },
    ])
    const operations = createStripeOperations(
      createStripeClient('sk_test_offline_only', mock.fetch),
      'app-test',
    )
    expect(await operations.ensureCustomer({ workspaceId, email: 'one@example.com' })).toBe(
      'cus_workspace',
    )
    // 同一空间的另一位所有者：同一个幂等键、同样的创建参数，得到同一个客户
    expect(await operations.ensureCustomer({ workspaceId, email: 'two@example.com' })).toBe(
      'cus_workspace',
    )
    const [createA, updateA, createB, updateB] = mock.requests
    for (const create of [createA, createB]) {
      expect(create?.headers.get('idempotency-key')).toBe(`saas:customer:${workspaceId}`)
      expect([...(create?.body.keys() ?? [])].sort()).toEqual([
        'metadata[app]',
        'metadata[workspaceId]',
      ])
      expect(create?.body.get('metadata[workspaceId]')).toBe(workspaceId)
    }
    expect(createB?.body.toString()).toBe(createA?.body.toString())
    expect(updateA?.body.get('email')).toBe('one@example.com')
    expect(updateB?.body.get('email')).toBe('two@example.com')
    mock.complete()
    await expect(
      createStripeOperations(createStripeClient('sk_test_offline_only', mock.fetch)).ensureCustomer(
        {
          workspaceId: 'not-a-uuid',
          email: 'buyer@example.com',
        },
      ),
    ).rejects.toThrow('UUID')
  })
})

describe('Stripe subscription management', () => {
  it('upgrades the existing item with immediate proration and preserves quantity', async () => {
    const mock = mockStripe([
      {
        method: 'GET',
        path: '/v1/subscriptions/sub_test',
        body: { ...subscription, schedule: 'sub_sched_test' },
      },
      { method: 'POST', path: '/v1/subscription_schedules/sub_sched_test/release', body: schedule },
      { method: 'POST', path: '/v1/subscriptions/sub_test', body: subscription },
    ])
    await mock.operations.changePlan('sub_test', targetPrice, { atPeriodEnd: false })
    const body = mock.requests[2]?.body
    expect(body?.get('items[0][id]')).toBe('si_test')
    expect(body?.get('items[0][price]')).toBe('price_next')
    expect(body?.get('items[0][quantity]')).toBe('2')
    expect(body?.get('proration_behavior')).toBe('always_invoice')
    expect(body?.get('payment_behavior')).toBe('error_if_incomplete')
    expect(body?.get('metadata[planPriceId]')).toBe(nextPriceId)
    mock.complete()
  })

  it('defers an interval change to the item period end and restarts the anchor there', async () => {
    const mock = mockStripe([
      { method: 'GET', path: '/v1/subscriptions/sub_test', body: subscription },
      { method: 'POST', path: '/v1/subscription_schedules', body: schedule },
      { method: 'POST', path: '/v1/subscription_schedules/sub_sched_test', body: schedule },
    ])
    await mock.operations.changePlan(
      'sub_test',
      { ...targetPrice, interval: 'year' },
      { atPeriodEnd: true },
    )
    expect(mock.requests[1]?.body.toString()).toBe('from_subscription=sub_test')
    expect(mock.requests[1]?.headers.get('idempotency-key')).toBeTruthy()
    const body = mock.requests[2]?.body
    expect(body?.get('phases[0][start_date]')).toBe('1800000000')
    expect(body?.get('phases[0][end_date]')).toBe('1802592000')
    expect(body?.get('phases[0][items][0][price]')).toBe('price_current')
    expect(body?.get('phases[1][start_date]')).toBe('1802592000')
    expect(body?.get('phases[1][items][0][price]')).toBe('price_next')
    expect(body?.get('phases[1][duration][interval]')).toBe('year')
    expect(body?.get('phases[1][metadata][planPriceId]')).toBe(nextPriceId)
    expect(body?.get('phases[0][discounts][0][discount]')).toBe('di_test')
    expect(body?.get('phases[1][default_tax_rates][0]')).toBe('txr_test')
    expect(body?.get('phases[0][default_payment_method]')).toBe('pm_test')
    expect(body?.get('phases[0][invoice_settings][footer]')).toBe('Invoice footer')
    expect(body?.get('phases[1][items][0][discounts][0][discount]')).toBe('di_item')
    expect(body?.get('phases[1][items][0][tax_rates][0]')).toBe('txr_item')
    expect(body?.get('proration_behavior')).toBe('none')
    expect(body?.get('phases[1][proration_behavior]')).toBe('none')
    expect(body?.get('end_behavior')).toBe('release')
    // 周期变更必须从新阶段起点重置锚点，否则 Stripe 把当前周期延长为新周期且不开票
    expect(body?.get('phases[1][billing_cycle_anchor]')).toBe('phase_start')
    expect(body?.get('phases[0][billing_cycle_anchor]')).toBeNull()
    mock.complete()
  })

  it('keeps the original anchor for a same-interval downgrade', async () => {
    const mock = mockStripe([
      { method: 'GET', path: '/v1/subscriptions/sub_test', body: subscription },
      { method: 'POST', path: '/v1/subscription_schedules', body: schedule },
      { method: 'POST', path: '/v1/subscription_schedules/sub_sched_test', body: schedule },
    ])
    await mock.operations.changePlan('sub_test', targetPrice, { atPeriodEnd: true })
    const body = mock.requests[2]?.body
    expect(body?.get('phases[1][duration][interval]')).toBe('month')
    expect(body?.get('phases[1][items][0][price]')).toBe('price_next')
    expect(body?.get('phases[0][billing_cycle_anchor]')).toBeNull()
    expect(body?.get('phases[1][billing_cycle_anchor]')).toBeNull()
    mock.complete()
  })

  it('reuses an adapter managed schedule for a subsequent downgrade', async () => {
    const mock = mockStripe([
      {
        method: 'GET',
        path: '/v1/subscriptions/sub_test',
        body: { ...subscription, schedule: 'sub_sched_test' },
      },
      {
        method: 'GET',
        path: '/v1/subscription_schedules/sub_sched_test',
        body: {
          ...schedule,
          metadata: { saasManaged: 'plan_change' },
          phases: [...schedule.phases, { start_date: 1802592000 }],
        },
      },
      { method: 'POST', path: '/v1/subscription_schedules/sub_sched_test', body: schedule },
    ])
    await mock.operations.changePlan('sub_test', targetPrice, { atPeriodEnd: true })
    mock.complete()
  })

  it('uses a fresh schedule request key after an earlier schedule was released', async () => {
    const replies = [
      { method: 'GET', path: '/v1/subscriptions/sub_test', body: subscription },
      { method: 'POST', path: '/v1/subscription_schedules', body: schedule },
      { method: 'POST', path: '/v1/subscription_schedules/sub_sched_test', body: schedule },
    ]
    const mock = mockStripe([...replies, ...replies])
    await mock.operations.changePlan('sub_test', targetPrice, { atPeriodEnd: true })
    // Both retrieves represent an unscheduled subscription after cancel/resume.
    await mock.operations.changePlan('sub_test', targetPrice, { atPeriodEnd: true })
    mock.complete()
    // 两次改期各自新建一个 schedule：第 2 个和第 5 个请求，请求键不能相同
    expect(mock.requests[1]?.path).toBe('/v1/subscription_schedules')
    expect(mock.requests[4]?.path).toBe('/v1/subscription_schedules')
    expect(mock.requests[1]?.headers.get('idempotency-key')).toBeTruthy()
    expect(mock.requests[1]?.headers.get('idempotency-key')).not.toBe(
      mock.requests[4]?.headers.get('idempotency-key'),
    )
  })

  it.each([true, false])(
    'cancels atPeriodEnd=%s after releasing a pending schedule',
    async (atPeriodEnd) => {
      const mock = mockStripe([
        {
          method: 'GET',
          path: '/v1/subscriptions/sub_test',
          body: { ...subscription, schedule: 'sub_sched_test' },
        },
        {
          method: 'POST',
          path: '/v1/subscription_schedules/sub_sched_test/release',
          body: schedule,
        },
        {
          method: atPeriodEnd ? 'POST' : 'DELETE',
          path: '/v1/subscriptions/sub_test',
          body: subscription,
        },
      ])
      await mock.operations.cancelSubscription('sub_test', { atPeriodEnd })
      if (atPeriodEnd) expect(mock.requests[2]?.body.get('cancel_at_period_end')).toBe('true')
      mock.complete()
    },
  )

  it('resumes renewal and opens the portal with the supplied return URL', async () => {
    const mock = mockStripe([
      {
        method: 'GET',
        path: '/v1/subscriptions/sub_test',
        body: { ...subscription, cancel_at_period_end: true, cancel_at: 1802592000 },
      },
      { method: 'POST', path: '/v1/subscriptions/sub_test', body: subscription },
      {
        method: 'POST',
        path: '/v1/billing_portal/sessions',
        body: { url: 'https://billing.stripe.com/offline' },
      },
    ])
    await mock.operations.resumeSubscription('sub_test')
    expect(mock.requests[1]?.body.get('cancel_at_period_end')).toBe('false')
    expect(mock.requests[1]?.body.has('cancel_at')).toBe(false)
    expect(await mock.operations.getPortalUrl('cus_test', 'https://app.example/billing')).toBe(
      'https://billing.stripe.com/offline',
    )
    expect(mock.requests[2]?.body.get('customer')).toBe('cus_test')
    expect(mock.requests[2]?.body.get('return_url')).toBe('https://app.example/billing')
  })

  // Customer Portal 的周期末取消：cancel_at=周期末、cancel_at_period_end 仍为 false（xuanxue 实测）
  const portalCanceled = { ...subscription, cancel_at: 1802592000, canceled_at: 1801000000 }

  it('resumes a portal-style cancellation by clearing cancel_at', async () => {
    const mock = mockStripe([
      { method: 'GET', path: '/v1/subscriptions/sub_test', body: portalCanceled },
      { method: 'POST', path: '/v1/subscriptions/sub_test', body: subscription },
    ])
    await mock.operations.resumeSubscription('sub_test')
    expect(mock.requests[1]?.body.get('cancel_at')).toBe('')
    expect(mock.requests[1]?.body.has('cancel_at_period_end')).toBe(false)
    mock.complete()
  })

  it.each([true, false])(
    'rejects plan changes (atPeriodEnd=%s) while a portal cancellation is pending',
    async (atPeriodEnd) => {
      const mock = mockStripe([
        { method: 'GET', path: '/v1/subscriptions/sub_test', body: portalCanceled },
      ])
      await expect(
        mock.operations.changePlan('sub_test', targetPrice, { atPeriodEnd }),
      ).rejects.toThrow('Resume the subscription')
      mock.complete()
    },
  )

  it('does not treat a far-future cancel_at as a period-end cancellation', async () => {
    const mock = mockStripe([
      {
        method: 'GET',
        path: '/v1/subscriptions/sub_test',
        body: { ...subscription, cancel_at: 1802592000 + 86400 * 60 },
      },
      { method: 'POST', path: '/v1/subscriptions/sub_test', body: subscription },
    ])
    await mock.operations.changePlan('sub_test', targetPrice, { atPeriodEnd: false })
    expect(mock.requests[1]?.body.get('items[0][price]')).toBe('price_next')
    mock.complete()
  })

  it('rejects multi-item subscriptions before a destructive plan update', async () => {
    const mock = mockStripe([
      {
        method: 'GET',
        path: '/v1/subscriptions/sub_test',
        body: {
          ...subscription,
          items: { ...subscription.items, has_more: true },
        },
      },
    ])
    await expect(
      mock.operations.changePlan('sub_test', targetPrice, { atPeriodEnd: false }),
    ).rejects.toThrow('single subscription item')
    mock.complete()
  })
})

describe('Stripe refunds and immutable plan prices', () => {
  it('rejects an empty refund request key before any money operation', async () => {
    const mock = mockStripe([])
    await expect(
      mock.operations.refund({
        providerPaymentId: 'pi_test',
        kind: 'one_time',
        currency: 'usd',
        idempotencyKey: '',
        amount: 1200,
      }),
    ).rejects.toThrow('idempotency key')
    mock.complete()
  })
  it.each([undefined, 1200])('reuses the refund request key with amount=%s', async (amount) => {
    const mock = mockStripe(
      Array.from({ length: 2 }, () => ({
        method: 'POST',
        path: '/v1/refunds',
        body: { id: 're_test' },
      })),
    )
    const input: RefundInput = {
      providerPaymentId: 'pi_test',
      kind: 'one_time',
      currency: 'usd',
      idempotencyKey: 'refund-request-1',
      ...(amount === undefined ? {} : { amount }),
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await mock.operations.refund(input)).toEqual({ providerRefundId: 're_test' })
      expect(mock.requests[attempt]?.headers.get('idempotency-key')).toBe(input.idempotencyKey)
      expect(mock.requests[attempt]?.body.get('payment_intent')).toBe('pi_test')
      expect(mock.requests[attempt]?.body.get('amount')).toBe(
        amount === undefined ? null : String(amount),
      )
    }
    mock.complete()
  })

  const sync: PlanSyncInput = {
    plan: { id: planId, key: 'pro', name: 'Pro', type: 'subscription', active: true },
    price,
    idempotencyKey: 'price-sync-1',
  }
  const remotePrice = {
    id: 'price_current',
    unit_amount: 2000,
    currency: 'usd',
    recurring: { interval: 'month', interval_count: 1 },
    metadata: { planId, planPriceId },
  }

  it('reuses a matching immutable mapping with no remote mutations', async () => {
    const mock = mockStripe([
      { method: 'GET', path: '/v1/prices/price_current', body: remotePrice },
    ])
    expect(await mock.operations.syncPlan({ ...sync, providerPriceId: 'price_current' })).toEqual({
      providerPriceId: 'price_current',
    })
    mock.complete()
  })

  it('rejects mapping drift instead of changing the existing price', async () => {
    const mock = mockStripe([
      {
        method: 'GET',
        path: '/v1/prices/price_current',
        body: { ...remotePrice, unit_amount: 999 },
      },
    ])
    await expect(
      mock.operations.syncPlan({ ...sync, providerPriceId: 'price_current' }),
    ).rejects.toThrow('Immutable')
    mock.complete()
  })

  const productId = `saas_plan_${planId.replaceAll('-', '')}`
  /** 一页价格列表 */
  const page = (data: unknown[], hasMore = false): MockReply => ({
    method: 'GET',
    path: '/v1/prices',
    body: { object: 'list', data, has_more: hasMore },
  })
  /** 占位时先按查找键、再按商品与本地标识找回已建价格（在售、已归档各查一次）；这里都没找到 */
  const noRemotePrice: MockReply[] = [page([]), page([]), page([]), page([])]
  const remoteCreated = { ...remotePrice, id: 'price_created', product: productId, active: true }

  it('creates a product only when absent and creates a price under a stable sync key', async () => {
    const mock = mockStripe([
      ...noRemotePrice,
      {
        method: 'GET',
        path: `/v1/products/${productId}`,
        status: 404,
        body: {
          error: {
            type: 'invalid_request_error',
            code: 'resource_missing',
            message: 'Missing product',
          },
        },
      },
      { method: 'POST', path: '/v1/products', body: { id: productId } },
      { method: 'POST', path: '/v1/prices', body: { id: 'price_new', active: true } },
    ])
    expect(await mock.operations.syncPlan(sync)).toEqual({
      providerPriceId: 'price_new',
      active: true,
    })
    expect(mock.requests[5]?.headers.get('idempotency-key')).toBe(`saas:product:${planId}`)
    expect(mock.requests[6]?.headers.get('idempotency-key')).toBe(sync.idempotencyKey)
    expect(mock.requests[6]?.body.get('product')).toBe(productId)
    expect(mock.requests[6]?.body.get('unit_amount')).toBe('2000')
    expect(mock.requests[6]?.body.get('recurring[interval]')).toBe('month')
    expect(mock.requests[6]?.body.get('metadata[planPriceId]')).toBe(planPriceId)
    // 长期查找键：幂等记录过期后重跑也能找回这条价格
    expect(mock.requests[6]?.body.get('lookup_key')).toBe(`saas_plan_price_${planPriceId}`)
    mock.complete()
  })

  it('reuses the product when adding a one-time credit pack price', async () => {
    const mock = mockStripe([
      ...noRemotePrice,
      { method: 'GET', path: `/v1/products/${productId}`, body: { id: productId } },
      { method: 'POST', path: '/v1/prices', body: { id: 'price_pack' } },
    ])
    await mock.operations.syncPlan({
      ...sync,
      plan: { ...sync.plan, type: 'credit_pack' },
      price: { ...sync.price, interval: null },
    })
    expect(mock.requests[5]?.body.get('product')).toBe(productId)
    expect(mock.requests[5]?.body.has('recurring[interval]')).toBe(false)
    mock.complete()
  })

  it('propagates Stripe errors without masking them as product absence', async () => {
    const mock = mockStripe([
      ...noRemotePrice,
      {
        method: 'GET',
        path: `/v1/products/${productId}`,
        status: 401,
        body: { error: { type: 'authentication_error', message: 'Invalid offline test key' } },
      },
    ])
    const error = await mock.operations.syncPlan(sync).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(CatalogSyncStepError)
    expect(error).toMatchObject({ step: 'look up the product', product: productId })
    expect((error as Error).cause).toBeInstanceOf(Stripe.errors.StripeAuthenticationError)
    mock.complete()
  })

  const missingProduct = (path: string): MockReply => ({
    method: 'GET',
    path,
    status: 404,
    body: {
      error: {
        type: 'invalid_request_error',
        code: 'resource_missing',
        param: 'product',
        message: `No such product: '${productId}'`,
      },
    },
  })

  it('首次建价：商品还不存在时按商品查价格视为没有已建价格，接着建商品再建价格', async () => {
    const mock = mockStripe([
      page([]),
      page([]),
      missingProduct('/v1/prices'),
      missingProduct(`/v1/products/${productId}`),
      { method: 'POST', path: '/v1/products', body: { id: productId } },
      { method: 'POST', path: '/v1/prices', body: { id: 'price_first', active: true } },
    ])
    const result = await mock.operations.syncPlan(sync).catch((error: unknown) => error)
    expect(mock.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      'GET /v1/prices',
      'GET /v1/prices',
      'GET /v1/prices',
      `GET /v1/products/${productId}`,
      'POST /v1/products',
      'POST /v1/prices',
    ])
    expect(mock.requests[2]?.query.get('product')).toBe(productId)
    expect(result).toEqual({ providerPriceId: 'price_first', active: true })
    expect(mock.requests[4]?.body.get('id')).toBe(productId)
    expect(mock.requests[5]?.body.get('product')).toBe(productId)
    mock.complete()
  })

  it('同步某一步请求失败：报错写明步骤和对象编号，原错误留在 cause', async () => {
    const mapped = mockStripe([
      {
        method: 'GET',
        path: '/v1/prices/price_current',
        status: 404,
        body: { error: { type: 'invalid_request_error', code: 'resource_missing', message: 'x' } },
      },
    ])
    const lost = await mapped.operations
      .syncPlan({ ...sync, providerPriceId: 'price_current' })
      .catch((error: unknown) => error)
    expect(lost).toBeInstanceOf(CatalogSyncStepError)
    expect(lost).toMatchObject({
      step: 'look up the mapped price',
      price: 'price_current',
      planPriceId,
      reason: 'resource_missing',
    })
    expect((lost as Error).message).toBe(
      'stripe request failed at step "look up the mapped price" for price price_current (resource_missing)',
    )
    mapped.complete()
    // 按查找键查价失败：同时带上查找键和已知的商品编号
    const keyed = mockStripe([
      {
        method: 'GET',
        path: '/v1/prices',
        status: 403,
        body: {
          error: { type: 'invalid_request_error', code: 'secret_key_required', message: 'x' },
        },
      },
    ])
    const keyedError = await keyed.operations.syncPlan(sync).catch((error: unknown) => error)
    expect(keyedError).toMatchObject({
      step: 'find created prices by lookup key',
      lookupKey: `saas_plan_price_${planPriceId}`,
      product: productId,
      reason: 'secret_key_required',
    })
    expect((keyedError as Error).message).toContain(
      `lookup key saas_plan_price_${planPriceId} on product ${productId}`,
    )
    keyed.complete()
    const product = mockStripe([
      ...noRemotePrice,
      missingProduct(`/v1/products/${productId}`),
      {
        method: 'POST',
        path: '/v1/products',
        status: 400,
        body: {
          error: { type: 'invalid_request_error', code: 'parameter_missing', message: 'x' },
        },
      },
    ])
    await expect(product.operations.syncPlan(sync)).rejects.toMatchObject({
      step: 'create the product',
      product: productId,
      reason: 'parameter_missing',
    })
    product.complete()
  })

  it('报错不回显不合格式的映射值、不认可的错误码和 Stripe 的说明文字', async () => {
    const secret = 'acme-private-token-abc'
    const mock = mockStripe([
      {
        method: 'GET',
        path: `/v1/prices/${secret}`,
        status: 404,
        body: {
          error: {
            type: 'invalid_request_error',
            code: 'private-code-xyz',
            message: `No such price: '${secret}' detail-text`,
          },
        },
      },
    ])
    const error = await mock.operations
      .syncPlan({ ...sync, providerPriceId: secret })
      .catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(CatalogSyncStepError)
    const printed = [(error as Error).message, ...(error as CatalogSyncStepError).instructions()]
    expect(printed.join('\n')).toContain('price [unrecognized price id] (invalid_request_error)')
    for (const leaked of [secret, 'private-code-xyz', 'detail-text'])
      expect(printed.join('\n')).not.toContain(leaked)
    mock.complete()
  })

  it('按商品查价翻页中途报资源不存在（缺的是游标）：带步骤和商品编号失败，不建价格', async () => {
    const legacyMatch = { ...remoteCreated, id: 'price_legacy' }
    const mock = mockStripe([
      page([]),
      page([]),
      page([legacyMatch], true),
      {
        method: 'GET',
        path: '/v1/prices',
        status: 404,
        body: {
          error: {
            type: 'invalid_request_error',
            code: 'resource_missing',
            param: 'starting_after',
            message: 'No such price',
          },
        },
      },
    ])
    const error = await mock.operations.syncPlan(sync).catch((caught: unknown) => caught)
    expect(error).toMatchObject({
      step: 'find created prices on the product',
      product: productId,
      reason: 'resource_missing',
    })
    expect(mock.requests[3]?.query.get('starting_after')).toBe('price_legacy')
    expect(mock.requests.filter((r) => r.method === 'POST')).toEqual([])
    mock.complete()
  })

  it('按商品查价第一页报资源不存在、指明的是别的字段：不查商品、不建，带步骤和商品编号失败', async () => {
    const mock = mockStripe([
      page([]),
      page([]),
      {
        method: 'GET',
        path: '/v1/prices',
        status: 404,
        body: {
          error: {
            type: 'invalid_request_error',
            code: 'resource_missing',
            param: 'price',
            message: 'x',
          },
        },
      },
    ])
    await expect(mock.operations.syncPlan(sync)).rejects.toMatchObject({
      step: 'find created prices on the product',
      product: productId,
      reason: 'resource_missing',
    })
    expect(mock.requests.map((r) => `${r.method} ${r.path}`)).toEqual(
      Array(3).fill('GET /v1/prices'),
    )
    mock.complete()
  })

  it('按商品查价第一页报资源不存在但没指明缺什么：单独查商品确认不存在才继续建，商品存在就失败', async () => {
    const unnamed: MockReply = {
      method: 'GET',
      path: '/v1/prices',
      status: 404,
      body: { error: { type: 'invalid_request_error', code: 'resource_missing', message: 'x' } },
    }
    const absent = mockStripe([
      page([]),
      page([]),
      unnamed,
      missingProduct(`/v1/products/${productId}`),
      missingProduct(`/v1/products/${productId}`),
      { method: 'POST', path: '/v1/products', body: { id: productId } },
      { method: 'POST', path: '/v1/prices', body: { id: 'price_first', active: true } },
    ])
    expect(await absent.operations.syncPlan(sync)).toEqual({
      providerPriceId: 'price_first',
      active: true,
    })
    absent.complete()
    const present = mockStripe([
      page([]),
      page([]),
      unnamed,
      { method: 'GET', path: `/v1/products/${productId}`, body: { id: productId } },
    ])
    await expect(present.operations.syncPlan(sync)).rejects.toMatchObject({
      step: 'find created prices on the product',
      product: productId,
    })
    expect(present.requests.filter((r) => r.method === 'POST')).toEqual([])
    present.complete()
  })

  /** 有状态的离线 Stripe：按真实规则记住建过的商品和价格，按查找键、商品与在售状态查询 */
  function statefulStripe(preset: { products?: string[] } = {}) {
    const products = new Set(preset.products ?? [])
    const prices: Record<string, unknown>[] = []
    const writes: string[] = []
    const missing = (param: string) =>
      Response.json(
        { error: { type: 'invalid_request_error', code: 'resource_missing', param, message: 'x' } },
        { status: 404 },
      )
    const fetchFn: typeof fetch = async (input, init) => {
      const url = new URL(String(input))
      const method = init?.method ?? 'GET'
      const body = new URLSearchParams(String(init?.body ?? ''))
      const query = url.searchParams
      if (method === 'GET' && url.pathname === '/v1/prices') {
        const product = query.get('product')
        if (product && !products.has(product)) return missing('product')
        const key = query.get('lookup_keys[0]')
        const active = query.get('active') === 'true'
        const data = prices.filter(
          (p) =>
            p.active === active &&
            (key === null || p.lookup_key === key) &&
            (product === null || p.product === product),
        )
        return Response.json({ object: 'list', data, has_more: false })
      }
      const one = /^\/v1\/prices\/(\w+)$/.exec(url.pathname)
      if (method === 'GET' && one) {
        const found = prices.find((p) => p.id === one[1])
        return found ? Response.json(found) : missing('price')
      }
      const product = /^\/v1\/products\/(\w+)$/.exec(url.pathname)
      if (method === 'GET' && product)
        return products.has(product[1] ?? '')
          ? Response.json({ id: product[1], object: 'product' })
          : missing('id')
      if (method === 'POST' && url.pathname === '/v1/products') {
        writes.push('product')
        products.add(body.get('id') ?? '')
        return Response.json({ id: body.get('id'), object: 'product' })
      }
      if (method === 'POST' && url.pathname === '/v1/prices') {
        writes.push('price')
        const interval = body.get('recurring[interval]')
        const created = {
          id: `price_stateful_${prices.length + 1}`,
          object: 'price',
          active: body.get('active') === 'true',
          product: body.get('product'),
          unit_amount: Number(body.get('unit_amount')),
          currency: body.get('currency'),
          recurring: interval ? { interval, interval_count: 1 } : null,
          lookup_key: body.get('lookup_key'),
          metadata: {
            planId: body.get('metadata[planId]'),
            planPriceId: body.get('metadata[planPriceId]'),
          },
        }
        prices.push(created)
        return Response.json(created)
      }
      throw new Error(`Unexpected offline request: ${method} ${url.pathname}`)
    }
    return {
      operations: createStripeOperations(createStripeClient('sk_test_offline_only', fetchFn)),
      writes,
      products,
    }
  }

  it('同一份有状态替身：首次建价建商品和价格；本地回写没提交与已映射两种重跑都不再写', async () => {
    const stripe = statefulStripe()
    const first = await stripe.operations.syncPlan(sync)
    expect(first).toEqual({ providerPriceId: 'price_stateful_1', active: true })
    expect(stripe.writes).toEqual(['product', 'price'])
    expect(stripe.products.has(productId)).toBe(true)
    // 本地回写没提交：仍是占位，按查找键找回同一条
    expect(await stripe.operations.syncPlan(sync)).toEqual(first)
    // 已映射：按原编号核对
    expect(
      await stripe.operations.syncPlan({ ...sync, providerPriceId: first.providerPriceId }),
    ).toEqual(first)
    expect(stripe.writes).toEqual(['product', 'price'])
  })

  it('同一份有状态替身：商品已按固定编号预建时只建价格，重跑不再写', async () => {
    const stripe = statefulStripe({ products: [productId] })
    const first = await stripe.operations.syncPlan(sync)
    expect(stripe.writes).toEqual(['price'])
    expect(await stripe.operations.syncPlan(sync)).toEqual(first)
    expect(stripe.writes).toEqual(['price'])
  })

  it('Stripe 已建、本地回写没提交且幂等记录已过期：按查找键找回原价格，不再新建', async () => {
    const mock = mockStripe([page([remoteCreated]), page([])])
    const result = await mock.operations.syncPlan(sync).catch((error: unknown) => error)
    // 先断言只查不建：找回失效时这里直接报出跳过查找、转去建商品和价格的请求
    expect(mock.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      'GET /v1/prices',
      'GET /v1/prices',
    ])
    expect(mock.requests.map((r) => r.query.get('active'))).toEqual(['true', 'false'])
    expect(mock.requests[0]?.query.get('lookup_keys[0]')).toBe(`saas_plan_price_${planPriceId}`)
    expect(result).toEqual({ providerPriceId: 'price_created', active: true })
    expect(mock.requests[0]?.headers.get('idempotency-key')).toBeNull()
    mock.complete()
  })

  it('没有查找键的旧价格：按商品与本地标识找回；多个候选时停下让人核对；不一致时拒绝', async () => {
    const legacy = mockStripe([page([]), page([]), page([remoteCreated]), page([])])
    const recovered = await legacy.operations.syncPlan(sync).catch((error: unknown) => error)
    expect(legacy.requests.map((r) => `${r.method} ${r.path}`)).toEqual(
      Array(4).fill('GET /v1/prices'),
    )
    expect(legacy.requests[2]?.query.get('product')).toBe(productId)
    expect(recovered).toMatchObject({ providerPriceId: 'price_created' })
    legacy.complete()
    const twice = mockStripe([
      page([]),
      page([]),
      page([remoteCreated, { ...remoteCreated, id: 'price_dup' }]),
    ])
    const error = await twice.operations.syncPlan(sync).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(CatalogMappingConflictError)
    expect(error).toMatchObject({
      container: productId,
      candidates: ['price_created', 'price_dup'],
    })
    twice.complete()
    const drifted = mockStripe([page([{ ...remoteCreated, unit_amount: 999 }]), page([])])
    await expect(drifted.operations.syncPlan(sync)).rejects.toThrow('Immutable')
    drifted.complete()
  })

  it('已归档的旧价格（无查找键或有查找键）：找回原编号、回报不可售，不新建', async () => {
    const archived = { ...remoteCreated, id: 'price_archived', active: false }
    const noKey = mockStripe([page([]), page([]), page([]), page([archived])])
    expect(await noKey.operations.syncPlan(sync)).toEqual({
      providerPriceId: 'price_archived',
      active: false,
    })
    expect(noKey.requests.map((r) => r.query.get('active'))).toEqual([
      'true',
      'false',
      'true',
      'false',
    ])
    noKey.complete()
    const keyed = mockStripe([page([]), page([archived])])
    expect(await keyed.operations.syncPlan(sync)).toEqual({
      providerPriceId: 'price_archived',
      active: false,
    })
    keyed.complete()
  })

  it('旧价格在后续页：逐页查完再决定，不新建', async () => {
    const newer = Array.from({ length: 100 }, (_, index) => ({
      ...remoteCreated,
      id: `price_other_${index}`,
      metadata: { planId, planPriceId: 'another-local-price' },
    }))
    const mock = mockStripe([
      page([]),
      page([]),
      page(newer, true),
      page([remoteCreated]),
      page([]),
    ])
    expect(await mock.operations.syncPlan(sync)).toEqual({
      providerPriceId: 'price_created',
      active: true,
    })
    expect(mock.requests[3]?.query.get('starting_after')).toBe('price_other_99')
    mock.complete()
  })

  it('候选分散在两页或在售与已归档各一条：停下让人核对，不采用第一条', async () => {
    const crossPage = mockStripe([
      page([]),
      page([]),
      page([remoteCreated], true),
      page([{ ...remoteCreated, id: 'price_dup' }]),
    ])
    await expect(crossPage.operations.syncPlan(sync)).rejects.toBeInstanceOf(
      CatalogMappingConflictError,
    )
    crossPage.complete()
    const crossState = mockStripe([
      page([]),
      page([]),
      page([remoteCreated]),
      page([{ ...remoteCreated, id: 'price_old', active: false }]),
    ])
    await expect(crossState.operations.syncPlan(sync)).rejects.toMatchObject({
      candidates: ['price_created', 'price_old'],
    })
    crossState.complete()
  })

  it('并发重跑：查找键唯一，第二条创建被 Stripe 拒绝，不会多建', async () => {
    const mock = mockStripe([
      ...noRemotePrice,
      { method: 'GET', path: `/v1/products/${productId}`, body: { id: productId } },
      {
        method: 'POST',
        path: '/v1/prices',
        status: 400,
        body: {
          error: {
            type: 'invalid_request_error',
            message: 'A price with lookup key saas_plan_price_x already exists.',
          },
        },
      },
    ])
    const error = await mock.operations.syncPlan(sync).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ step: 'create the price', product: productId })
    expect((error as Error).cause).toBeInstanceOf(Stripe.errors.StripeInvalidRequestError)
    mock.complete()
  })

  it('调价归档旧价：先读远端状态，在售才写 active=false 并带调用方给的幂等键；已归档只读不写；非 Stripe 编号不发请求', async () => {
    const mock = mockStripe([
      {
        method: 'GET',
        path: '/v1/prices/price_old',
        body: { ...remotePrice, id: 'price_old', active: true },
      },
      {
        method: 'POST',
        path: '/v1/prices/price_old',
        body: { ...remotePrice, id: 'price_old', active: false },
      },
      {
        method: 'GET',
        path: '/v1/prices/price_gone',
        body: { ...remotePrice, id: 'price_gone', active: false },
      },
    ])
    await mock.operations.archivePrice({
      providerPriceId: 'price_old',
      idempotencyKey: 'catalog:archive:stripe:old-id:new-id:run-1',
    })
    const post = mock.requests[1]
    expect([...(post?.body.keys() ?? [])]).toEqual(['active'])
    expect(post?.body.get('active')).toBe('false')
    expect(post?.headers.get('idempotency-key')).toBe('catalog:archive:stripe:old-id:new-id:run-1')
    await mock.operations.archivePrice({ providerPriceId: 'price_gone', idempotencyKey: 'k2' })
    await expect(
      mock.operations.archivePrice({ providerPriceId: 'unsynced:stripe:x', idempotencyKey: 'k' }),
    ).rejects.toThrow('Expected a Stripe Price ID')
    mock.complete()
  })

  it('已映射价格回报远端可售状态（Stripe 已归档为 false）', async () => {
    const mock = mockStripe([
      { method: 'GET', path: '/v1/prices/price_current', body: { ...remotePrice, active: false } },
    ])
    expect(await mock.operations.syncPlan({ ...sync, providerPriceId: 'price_current' })).toEqual({
      providerPriceId: 'price_current',
      active: false,
    })
    mock.complete()
  })
})

/** 价格同步的离线替身：按顺序应答，带站名后缀（与可选的已确认前缀）构造操作 */
function syncMock(replies: MockReply[], statementSuffix: string | null = null) {
  const requests: { method: string; path: string; body: URLSearchParams }[] = []
  const fetchFn: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    const method = init?.method ?? 'GET'
    const reply = replies[requests.length]
    requests.push({
      method,
      path: url.pathname,
      body: new URLSearchParams(String(init?.body ?? '')),
    })
    if (!reply || reply.path !== url.pathname || reply.method !== method)
      throw new Error(`Unexpected offline request: ${method} ${url.pathname}`)
    return new Response(JSON.stringify(reply.body), {
      status: reply.status ?? 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  return {
    operations: createStripeOperations(
      createStripeClient('sk_test_offline_only', fetchFn),
      null,
      statementSuffix,
    ),
    requests,
    complete: () => expect(requests).toHaveLength(replies.length),
  }
}

describe('订阅商品的卡账单站名（billing.statementSuffix）', () => {
  const productId = `saas_plan_${planId.replaceAll('-', '')}`
  const missing = {
    method: 'GET',
    path: `/v1/products/${productId}`,
    status: 404,
    body: { error: { type: 'invalid_request_error', code: 'resource_missing', message: 'x' } },
  }
  const sync: PlanSyncInput = {
    plan: { id: planId, key: 'pro', name: 'Pro', type: 'subscription', active: true },
    price,
    idempotencyKey: 'price-sync-1',
  }
  // 建价格前先按查找键与商品找回已建的价格（在售、已归档各查一次），这里都查不到
  const emptyPrices: MockReply = {
    method: 'GET',
    path: '/v1/prices',
    body: { object: 'list', data: [], has_more: false },
  }
  const noRemote: MockReply[] = [emptyPrices, emptyPrices, emptyPrices, emptyPrices]

  it('新建订阅商品时设商品描述「账户缩短前缀 后缀」', async () => {
    const mock = syncMock(
      [
        ...noRemote,
        missing,
        {
          method: 'GET',
          path: '/v1/account',
          body: {
            id: 'acct_x',
            settings: { card_payments: { statement_descriptor_prefix: 'LUCINUM' } },
          },
        },
        { method: 'POST', path: '/v1/products', body: { id: productId } },
        { method: 'POST', path: '/v1/prices', body: { id: 'price_new' } },
      ],
      'GANJIDAY',
    )
    await mock.operations.syncPlan(sync)
    expect(mock.requests[6]?.body.get('statement_descriptor')).toBe('LUCINUM GANJIDAY')
    mock.complete()
  })

  it('已有商品不改；积分包商品与未配置后缀时不读账户、不设描述', async () => {
    const existing = syncMock(
      [
        ...noRemote,
        { method: 'GET', path: `/v1/products/${productId}`, body: { id: productId } },
        { method: 'POST', path: '/v1/prices', body: { id: 'price_new' } },
      ],
      'GANJIDAY',
    )
    await existing.operations.syncPlan(sync)
    existing.complete()
    const pack = syncMock(
      [
        ...noRemote,
        missing,
        { method: 'POST', path: '/v1/products', body: { id: productId } },
        { method: 'POST', path: '/v1/prices', body: { id: 'price_pack' } },
      ],
      'GANJIDAY',
    )
    await pack.operations.syncPlan({
      ...sync,
      plan: { ...sync.plan, type: 'credit_pack' },
      price: { ...sync.price, interval: null },
    })
    expect(pack.requests[5]?.body.has('statement_descriptor')).toBe(false)
    pack.complete()
    const off = syncMock([
      ...noRemote,
      missing,
      { method: 'POST', path: '/v1/products', body: { id: productId } },
      { method: 'POST', path: '/v1/prices', body: { id: 'price_new' } },
    ])
    await off.operations.syncPlan(sync)
    expect(off.requests[5]?.body.has('statement_descriptor')).toBe(false)
    off.complete()
  })

  it('账户没有显式缩短前缀时取静态描述前 10 个字符（不把整段静态描述当前缀）', async () => {
    expect(effectiveStatementPrefix({ prefix: 'LUCINUM', descriptor: 'LONG MERCHANT NAME' })).toBe(
      'LUCINUM',
    )
    expect(effectiveStatementPrefix({ prefix: null, descriptor: 'LONG MERCHANT NAME' })).toBe(
      'LONG MERCH',
    )
    expect(effectiveStatementPrefix({ prefix: '', descriptor: null })).toBeNull()
    const mock = syncMock(
      [
        ...noRemote,
        missing,
        {
          method: 'GET',
          path: '/v1/account',
          body: {
            id: 'acct_x',
            settings: { payments: { statement_descriptor: 'LONG MERCHANT NAME' } },
          },
        },
        { method: 'POST', path: '/v1/products', body: { id: productId } },
        { method: 'POST', path: '/v1/prices', body: { id: 'price_new' } },
      ],
      'ARCANUMBER',
    )
    await mock.operations.syncPlan(sync)
    expect(mock.requests[6]?.body.get('statement_descriptor')).toBe('LONG MERCH ARCANUMBER')
    mock.complete()
  })

  it('正式同步给了已确认的前缀：新建商品用它生成描述，不再读账户（账户此时返回别的前缀也不用）', async () => {
    const requests: string[] = []
    const fetchFn: typeof fetch = async (input, init) => {
      const url = new URL(String(input))
      const method = init?.method ?? 'GET'
      requests.push(`${method} ${url.pathname}`)
      if (url.pathname === '/v1/account')
        return Response.json({
          id: 'acct_x',
          settings: { card_payments: { statement_descriptor_prefix: 'CHANGED' } },
        })
      if (method === 'GET' && url.pathname === '/v1/prices')
        return Response.json({ object: 'list', data: [], has_more: false })
      if (method === 'GET' && url.pathname.startsWith('/v1/products/'))
        return Response.json(
          { error: { type: 'invalid_request_error', code: 'resource_missing', message: 'x' } },
          { status: 404 },
        )
      if (method === 'POST' && url.pathname === '/v1/products') {
        const body = new URLSearchParams(String(init?.body ?? ''))
        return Response.json({
          id: productId,
          statement_descriptor: body.get('statement_descriptor'),
        })
      }
      if (method === 'POST' && url.pathname === '/v1/prices')
        return Response.json({ id: 'price_new', active: true })
      throw new Error(`Unexpected offline request: ${method} ${url.pathname}`)
    }
    const bodies: URLSearchParams[] = []
    const recording: typeof fetch = async (input, init) => {
      if ((init?.method ?? 'GET') === 'POST')
        bodies.push(new URLSearchParams(String(init?.body ?? '')))
      return fetchFn(input, init)
    }
    const operations = createStripeOperations(
      createStripeClient('sk_test_offline_only', recording),
      null,
      'ARCANUMBER',
      'LONG MERCH',
    )
    await operations.syncPlan(sync)
    await operations.syncPlan({
      ...sync,
      plan: { ...sync.plan, id: secondPlanId },
      idempotencyKey: 'price-sync-2',
    })
    expect(requests.filter((request) => request === 'GET /v1/account')).toHaveLength(0)
    expect(
      bodies
        .filter((body) => body.has('statement_descriptor'))
        .map((body) => body.get('statement_descriptor')),
    ).toEqual(['LONG MERCH ARCANUMBER', 'LONG MERCH ARCANUMBER'])
  })

  it('完整描述超长或含禁用字符时报错，写清怎么改', () => {
    expect(subscriptionStatementDescriptor('LUCINUM', 'ARCANUMBER')).toBe('LUCINUM ARCANUMBER')
    expect(() => subscriptionStatementDescriptor('VERYLONGPREFIX', 'ARCANUMBER')).toThrow(
      'shorten billing.statementSuffix',
    )
    expect(() => subscriptionStatementDescriptor('BAD*', 'X')).toThrow('5–22')
  })
})

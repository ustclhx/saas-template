import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  env: {} as Record<string, unknown>,
  process: vi.fn(),
  checkout: vi.fn(),
  eventsAvailable: true,
  emailAvailable: true,
  refund: vi.fn(),
  db: { transaction: vi.fn(), insert: vi.fn() },
  catalog: {
    plans: [{ id: 'pro', name: 'Pro' }],
    prices: [{ provider: 'stripe', available: true }],
  },
  deletion: vi.fn(),
  status: vi.fn(),
}))
vi.mock('../../server/runtime.ts', () => ({
  getWebRuntime: () => ({
    config: mocks.env,
    db: mocks.db,
    cache: { get: vi.fn(), put: vi.fn(), delete: vi.fn() },
    requestMeta: { clientIp: '198.51.100.42', requestId: 'test-request' },
    emailQueue: mocks.emailAvailable
      ? { available: true, value: { send: vi.fn() } }
      : { available: false },
    eventsQueue: mocks.eventsAvailable
      ? { available: true, value: { send: vi.fn() } }
      : { available: false },
  }),
}))
vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => (options: unknown) => options,
  isNotFound: () => false,
}))
vi.mock('@tanstack/react-start', () => ({
  createMiddleware: () => ({ server: () => ({}), client: () => ({}) }),
  createServerFn: () => {
    const builder = {
      middleware: () => builder,
      inputValidator: () => builder,
      validator: () => builder,
      // 与框架一致：不带参数调用时处理函数仍收到 { data: undefined }
      handler: (handler: (options: unknown) => unknown) => (options?: unknown) =>
        handler(options ?? { data: undefined }),
    }
    return builder
  },
}))
vi.mock('@tanstack/react-start/server', () => ({
  setResponseStatus: mocks.status,
  getRequest: () => new Request('https://app.test'),
}))
vi.mock('../../server/middleware.ts', () => ({ withRealSession: {}, withWorkspace: {} }))
vi.mock('../admin/admin.functions.ts', () => ({ adminMiddleware: {} }))
vi.mock('../admin/action.server.ts', () => ({
  withAdminAction: vi.fn(),
  withDelegatedAdminAction: vi.fn(),
}))
vi.mock('./admin-data.ts', () => ({
  listAdminPayments: async () => ({ rows: [] }),
  listAdminPurchases: vi.fn(),
  listAdminRefunds: async () => ({ rows: [{ id: 'refund', provider: 'stripe' }] }),
  listAdminSubscriptions: vi.fn(),
  listAdminWebhooks: async () => ({ rows: [{ id: 'event', provider: 'stripe' }] }),
}))
vi.mock('./customer-data.ts', async (original) => ({
  ...(await original<typeof import('./customer-data.ts')>()),
  customerBilling: async () => ({ summary: 'fixture' }),
  customerCatalog: async (_db: unknown, providers: unknown) => ({ providers }),
}))
vi.mock('@saas/db', async (original) => ({
  ...(await original<typeof import('@saas/db')>()),
  createDb: () => mocks.db,
}))
vi.mock('@saas/billing', async (original) => ({
  ...(await original<typeof import('@saas/billing')>()),
  processWebhook: mocks.process,
  createCheckout: mocks.checkout,
  submitRefundRequest: mocks.refund,
  createBillingDeletionStep: mocks.deletion,
  signupBonusAmount: async () => 0,
  listRefundablePayments: async () => [],
}))
vi.mock('../../server/template-config.ts', () => ({
  templateConfig: {
    credits: { enabled: true },
    billing: { enabled: true, providers: ['stripe', 'paypal'], refundWindowDays: 30 },
  },
}))
vi.mock('../marketing/pricing-cache.server.ts', () => ({
  pricingCache: { read: async () => mocks.catalog },
}))
vi.mock('../marketing/pricing-snapshot.ts', () => ({ pricingSnapshot: {} }))

import { handlePaymentWebhook } from '../../routes/api/billing/webhooks/$provider.ts'
import { getMarketingPricing } from '../marketing/pricing.functions.ts'
import {
  getAdminBilling,
  getAdminRefunds,
  getAdminWebhooks,
  replayAdminWebhook,
} from './admin.functions.ts'
import { checkoutCustomer, getCustomerBilling } from './customer.functions.ts'
import { createBillingDeletionSteps as billingDeletionSteps } from './deletion.server.ts'
import { getCustomerRefunds, requestCustomerRefund } from './refund.functions.ts'

beforeEach(() => {
  vi.clearAllMocks()
  for (const key of Object.keys(mocks.env)) delete mocks.env[key]
  mocks.env.HYPERDRIVE = { connectionString: 'offline' }
  mocks.eventsAvailable = true
  mocks.emailAvailable = true
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => vi.restoreAllMocks())

it.each([
  { SENTRY_ENVIRONMENT: 'production' },
  { PAYMENT_MODE: 'live', STRIPE_SECRET_KEY: 'sk_test_fixture' },
  { PAYMENT_MODE: 'test', STRIPE_SECRET_KEY: 'sk_live_fixture' },
])('invalid payment configuration returns 503 before webhook accounting: %j', async (env) => {
  Object.assign(mocks.env, env)
  const response = await handlePaymentWebhook(
    new Request('https://app.test/api/billing/webhooks/stripe', { method: 'POST', body: '{}' }),
    'stripe',
  )
  expect(response.status).toBe(503)
  expect(mocks.process).not.toHaveBeenCalled()
  expect(mocks.db.transaction).not.toHaveBeenCalled()
  expect(mocks.db.insert).not.toHaveBeenCalled()
})

it('invalid payment configuration leaves marketing prices visible and all providers unavailable', async () => {
  mocks.env.PAYMENT_MODE = 'invalid'
  const result = await (
    getMarketingPricing as unknown as () => Promise<
      typeof mocks.catalog & {
        providers: { available: boolean }[]
      }
    >
  )()
  expect(result.plans).toEqual(mocks.catalog.plans)
  expect(result.providers).toEqual([
    { id: 'stripe', available: false },
    { id: 'paypal', available: false },
  ])
  expect(result.prices[0]?.available).toBe(false)
})

it('ordinary auth creates deletion steps without payment configuration, then deletion rejects before writes', async () => {
  const db = mocks.db as unknown as Parameters<typeof billingDeletionSteps>[1]
  const [step] = billingDeletionSteps(mocks.env, db, {
    get: vi.fn(),
    put: vi.fn(),
    delete: vi.fn(),
  })
  expect(mocks.deletion).not.toHaveBeenCalled()
  await expect(
    step?.before?.({ actorUserId: 'actor', workspaceIds: ['workspace'], db }),
  ).rejects.toMatchObject({ code: 'BILLING_UNAVAILABLE', status: 503 })
  expect(mocks.deletion).not.toHaveBeenCalled()
  expect(mocks.db.transaction).not.toHaveBeenCalled()
})

it.each([checkoutCustomer, replayAdminWebhook])(
  'payment actions preserve their result format and set HTTP 503',
  async (action) => {
    const result = await (action as unknown as (input: unknown) => Promise<unknown>)({
      context: { db: mocks.db, workspaceReadOnly: false },
      data: {},
    })
    expect(result).toEqual({ ok: false, error: 'BILLING_UNAVAILABLE' })
    expect(mocks.status).toHaveBeenCalledWith(503)
    expect(mocks.db.transaction).not.toHaveBeenCalled()
  },
)

it('admin billing returns the actual live mode', async () => {
  mocks.env.PAYMENT_MODE = 'live'
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  const result = await (
    getAdminBilling as unknown as (input: unknown) => Promise<{ mode: string }>
  )({ context: { db: mocks.db }, data: {} })
  expect(result.mode).toBe('live')
})

it('missing event capability rejects a webhook before accounting writes', async () => {
  mocks.env.PAYMENT_MODE = 'test'
  mocks.env.STRIPE_SECRET_KEY = 'sk_test_fixture'
  mocks.env.STRIPE_WEBHOOK_SECRET = 'whsec_fixture'
  mocks.eventsAvailable = false
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  const response = await handlePaymentWebhook(
    new Request('https://app.test/api/billing/webhooks/stripe', { method: 'POST', body: '{}' }),
    'stripe',
  )
  expect(response.status).toBe(503)
  expect(mocks.process).not.toHaveBeenCalled()
  expect(mocks.db.transaction).not.toHaveBeenCalled()
})

it('checkout audit uses the trusted runtime IP and configured return URL', async () => {
  mocks.env.PAYMENT_MODE = 'test'
  mocks.env.APP_URL = 'https://configured.test'
  mocks.checkout.mockResolvedValue({ url: 'https://checkout.test' })
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  const result = await (checkoutCustomer as unknown as (input: unknown) => Promise<unknown>)({
    context: {
      db: mocks.db,
      workspaceReadOnly: false,
      workspace: { id: 'workspace', slug: 'team' },
      user: { id: 'user' },
    },
    data: { provider: 'stripe', planPriceId: 'price', idempotencyKey: 'key' },
  })
  expect(result).toEqual({ ok: true, result: { url: 'https://checkout.test' } })
  expect(mocks.checkout).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({
      ip: '198.51.100.42',
      successUrl:
        'https://configured.test/app/team/billing-return?provider=stripe&providerRef={CHECKOUT_SESSION_ID}',
    }),
  )
})

it.each(['events', 'email'] as const)(
  'missing %s queue rejects a refund before submission',
  async (queue) => {
    if (queue === 'events') mocks.eventsAvailable = false
    else mocks.emailAvailable = false
    const result = await (requestCustomerRefund as unknown as (input: unknown) => Promise<unknown>)(
      {
        context: { db: mocks.db, workspaceReadOnly: false },
        data: {},
      },
    )
    expect(result).toEqual({ ok: false, error: 'CAPABILITY_UNAVAILABLE' })
    expect(mocks.status).toHaveBeenCalledWith(503)
    expect(mocks.refund).not.toHaveBeenCalled()
    expect(mocks.db.transaction).not.toHaveBeenCalled()
  },
)

// ---------- 只读页面在支付未配置、部分配置、全部配置时 ----------

type Fn = (input: unknown) => Promise<Record<string, unknown>>
const call = (fn: unknown, input: unknown = {}) => (fn as Fn)(input)
const owner = {
  db: mocks.db,
  workspace: { id: 'workspace' },
  member: { role: 'owner' },
  user: { id: 'user', email: 'owner@example.test' },
  workspaceReadOnly: false,
}
const STRIPE = { STRIPE_SECRET_KEY: 'sk_test_fixture', STRIPE_WEBHOOK_SECRET: 'whsec_fixture' }
const PAYPAL = {
  PAYPAL_CLIENT_ID: 'paypal-client',
  PAYPAL_CLIENT_SECRET: 'paypal-secret',
  PAYPAL_WEBHOOK_ID: 'paypal-webhook',
}

it.each([
  [
    '未配置（生产收款关闭、不设 PAYMENT_MODE）',
    { SENTRY_ENVIRONMENT: 'production' },
    [false, false],
  ],
  ['配置无效', { PAYMENT_MODE: 'invalid' }, [false, false]],
  ['部分配置（只有 Stripe）', { PAYMENT_MODE: 'test', ...STRIPE }, [true, false]],
  ['全部配置', { PAYMENT_MODE: 'test', ...STRIPE, ...PAYPAL }, [true, true]],
] as const)(
  '%s：客户账单页、退款列表与后台三个列表照常返回，不设 503',
  async (_label, env, available) => {
    Object.assign(mocks.env, env)
    const expected = [
      { id: 'stripe', available: available[0] },
      { id: 'paypal', available: available[1] },
    ]
    const billing = await call(getCustomerBilling, { context: owner, data: { slug: 'team' } })
    expect(
      (billing.catalog as { providers: { id: string; available: boolean }[] }).providers.map(
        ({ id, available }) => ({ id, available }),
      ),
    ).toEqual(expected)
    const refunds = await call(getCustomerRefunds, { context: owner, data: { slug: 'team' } })
    expect(refunds.payments).toEqual([])
    // 退款列表照常返回；能否提交与服务端提交同一判断：整体收款不可用才关，单个渠道没配不关
    expect(refunds.canSubmit).toBe(available[0] || available[1])
    const admin = await call(getAdminBilling, { context: { db: mocks.db }, data: { offset: 0 } })
    expect(
      (admin.readiness as { id: string; available: boolean }[]).map(({ id, available }) => ({
        id,
        available,
      })),
    ).toEqual(expected)
    expect(admin.mode).toBe(available[0] || available[1] ? 'test' : null)
    const webhooks = await call(getAdminWebhooks, {
      context: { db: mocks.db },
      data: { offset: 0 },
    })
    expect((webhooks.rows as { replayAvailable: boolean }[])[0]?.replayAvailable).toBe(available[0])
    const adminRefunds = await call(getAdminRefunds, {
      context: { db: mocks.db },
      data: { offset: 0 },
    })
    expect((adminRefunds.rows as { providerAvailable: boolean }[])[0]?.providerAvailable).toBe(
      available[0],
    )
    expect(mocks.status).not.toHaveBeenCalled()
  },
)

it.each([
  ['未配置（生产收款关闭、不设 PAYMENT_MODE）', { SENTRY_ENVIRONMENT: 'production' }],
  ['配置无效', { PAYMENT_MODE: 'invalid' }],
] as const)('%s：写入仍拒绝，结账和退款申请返回原格式并设 503，不写入', async (_label, env) => {
  Object.assign(mocks.env, env)
  expect(await call(checkoutCustomer, { context: owner, data: {} })).toEqual({
    ok: false,
    error: 'BILLING_UNAVAILABLE',
  })
  expect(mocks.status).toHaveBeenCalledWith(503)
  expect(mocks.checkout).not.toHaveBeenCalled()
  mocks.status.mockClear()
  // 与退款列表 canSubmit=false 同一判断：服务端提交退款同样按 503 拒绝，不提交申请
  expect(await call(requestCustomerRefund, { context: owner, data: {} })).toEqual({
    ok: false,
    error: 'BILLING_UNAVAILABLE',
  })
  expect(mocks.status).toHaveBeenCalledWith(503)
  expect(mocks.refund).not.toHaveBeenCalled()
  expect(mocks.db.transaction).not.toHaveBeenCalled()
})

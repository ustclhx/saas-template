import { createPaymentRuntime } from '@saas/billing'
import type { Database } from '@saas/db'
import { newId } from '@saas/shared'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { handleBillingWebhook } from '../src/features/billing/webhook-http.ts'
import { createAdminTestDb } from './admin-test-resources.ts'

// 同一 Stripe 账户下的几个站都会收到全账户的通知。这里用离线签名从 HTTP 入口走到隔离库与队列：
// 明确标着别的站且本站没有记录的直接忽略；其余结果必须和没有这层判断时一样。
const db = createAdminTestDb()
// audit_log 对 app 只追加，清理走 migrator
const migrator = createAdminTestDb('migrator')
const secret = 'whsec_offline_synthetic'
const OWN = 'this-site'
const OTHER = 'other-site'
const created = 1_800_000_000
const features =
  '{"models":[],"maxConcurrentTasks":1,"maxSeats":1,"storageGb":1,"publicApi":false,"priorityQueue":false,"watermark":false}'

interface Site {
  user: string
  ws: string
  plan: string
  price: string
  customer: string
  sub: string
  order: string
  payment: string
  refund: string
  invoice: string
}
const sites: Site[] = []
/** 一组互不相干的编号；seed 之前本站库里一条都没有 */
function site(): Site {
  const key = newId().replaceAll('-', '')
  const fresh = {
    user: newId(),
    ws: newId(),
    plan: newId(),
    price: newId(),
    customer: `cus_${key}`,
    sub: `sub_${key}`,
    order: `cs_test_${key}`,
    payment: `pi_${key}`,
    refund: `re_${key}`,
    invoice: `in_${key}`,
  }
  sites.push(fresh)
  return fresh
}
async function seedSpace(s: Site) {
  await db.$client`insert into "user"(id,name,email) values(${s.user},'Buyer',${`${s.user}@foreign.example`})`
  await db.$client`insert into organization(id,name,slug) values(${s.ws},'Space',${s.ws})`
  await db.$client`insert into member(id,organization_id,user_id,role) values(${newId()},${s.ws},${s.user},'owner')`
}
async function seedPlan(s: Site, type: 'subscription' | 'credit_pack') {
  await db.$client`insert into plan(id,key,name,type,credits,features) values(${s.plan},${s.plan},'Fixture',${type},10,${features}::jsonb)`
  await db.$client`insert into plan_price(id,plan_id,provider,provider_price_id,interval,amount,currency) values(${s.price},${s.plan},'stripe',${`price_${s.price}`},${type === 'subscription' ? 'month' : null},1000,'USD')`
}
async function seedSubscription(s: Site) {
  await seedSpace(s)
  await seedPlan(s, 'subscription')
  const id = newId()
  await db.$client`insert into subscription(id,workspace_id,plan_id,plan_price_id,provider,provider_subscription_id,status,last_event_at) values(${id},${s.ws},${s.plan},${s.price},'stripe',${s.sub},'active',to_timestamp(${created - 100}))`
  return id
}
async function seedPurchase(s: Site, status: 'pending' | 'paid') {
  await seedSpace(s)
  await seedPlan(s, 'credit_pack')
  const id = newId()
  await db.$client`insert into purchase(id,workspace_id,user_id,plan_id,plan_price_id,provider,provider_order_id,status,amount,currency) values(${id},${s.ws},${s.user},${s.plan},${s.price},'stripe',${s.order},${status},1000,'USD')`
  return id
}
async function seedPayment(s: Site) {
  const purchase = await seedPurchase(s, 'paid')
  const id = newId()
  await db.$client`insert into payment(id,workspace_id,provider,provider_payment_id,purchase_id,plan_price_id,kind,amount,currency,paid_at) values(${id},${s.ws},'stripe',${s.payment},${purchase},${s.price},'one_time',1000,'USD',now())`
  return id
}

type Marker = Record<string, string>
const objects = {
  session: (s: Site, metadata: Marker, mode: 'payment' | 'subscription' = 'payment') => ({
    id: s.order,
    object: 'checkout.session',
    mode,
    ui_mode: 'hosted_page',
    status: 'complete',
    payment_status: 'paid',
    customer: s.customer,
    subscription: mode === 'subscription' ? s.sub : null,
    payment_intent: mode === 'payment' ? s.payment : null,
    amount_total: 1000,
    currency: 'usd',
    metadata,
  }),
  subscription: (s: Site, metadata: Marker, status = 'active') => ({
    id: s.sub,
    object: 'subscription',
    customer: s.customer,
    status,
    metadata,
    cancel_at_period_end: false,
    cancel_at: null,
    canceled_at: status === 'canceled' ? created : null,
    trial_end: null,
    items: {
      object: 'list',
      has_more: false,
      data: [
        {
          id: 'si_test',
          object: 'subscription_item',
          price: { id: `price_${s.price}` },
          quantity: 1,
          current_period_start: created,
          current_period_end: created + 2_592_000,
        },
      ],
    },
  }),
  invoice: (s: Site, metadata: Marker) => ({
    id: s.invoice,
    object: 'invoice',
    status: 'paid',
    billing_reason: 'subscription_cycle',
    customer: s.customer,
    currency: 'usd',
    metadata: {},
    parent: {
      type: 'subscription_details',
      quote_details: null,
      subscription_details: { subscription: s.sub, metadata },
    },
    lines: {
      object: 'list',
      has_more: false,
      data: [
        {
          id: 'il_test',
          object: 'line_item',
          amount: 1000,
          currency: 'usd',
          period: { start: created, end: created + 2_592_000 },
          parent: {
            type: 'subscription_item_details',
            subscription_item_details: { subscription: s.sub, proration: false },
          },
          // Stripe 在发票行上带订阅当前的元数据
          metadata,
          pricing: { type: 'price_details', price_details: { price: `price_${s.price}` } },
        },
      ],
    },
  }),
  refundedCharge: (s: Site, metadata: Marker) => ({
    id: `ch_${s.payment}`,
    object: 'charge',
    customer: s.customer,
    payment_intent: s.payment,
    amount: 1000,
    amount_refunded: 1000,
    currency: 'usd',
    metadata,
    refunds: {
      object: 'list',
      has_more: false,
      data: [
        {
          id: s.refund,
          object: 'refund',
          status: 'succeeded',
          charge: `ch_${s.payment}`,
          payment_intent: s.payment,
          amount: 1000,
          currency: 'usd',
        },
      ],
    },
  }),
  dispute: (s: Site, metadata: Marker) => ({
    id: `du_${s.payment}`,
    object: 'dispute',
    charge: `ch_${s.payment}`,
    payment_intent: s.payment,
    amount: 1000,
    currency: 'usd',
    metadata,
  }),
}
type Delivery = [type: string, object: Record<string, unknown>]
/** 网站处理的 9 种通知，各带自己位置上的标记 */
const deliveries: [string, (s: Site, marker: Marker) => Delivery][] = [
  [
    'checkout.session.completed (one-time)',
    (s, m) => ['checkout.session.completed', objects.session(s, m)],
  ],
  [
    'checkout.session.completed (subscription)',
    (s, m) => ['checkout.session.completed', objects.session(s, m, 'subscription')],
  ],
  [
    'checkout.session.async_payment_succeeded',
    (s, m) => ['checkout.session.async_payment_succeeded', objects.session(s, m)],
  ],
  [
    'customer.subscription.created',
    (s, m) => ['customer.subscription.created', objects.subscription(s, m)],
  ],
  [
    'customer.subscription.updated',
    (s, m) => ['customer.subscription.updated', objects.subscription(s, m, 'past_due')],
  ],
  [
    'customer.subscription.deleted',
    (s, m) => ['customer.subscription.deleted', objects.subscription(s, m, 'canceled')],
  ],
  ['invoice.paid', (s, m) => ['invoice.paid', objects.invoice(s, m)]],
  ['invoice.payment_failed', (s, m) => ['invoice.payment_failed', objects.invoice(s, m)]],
  ['charge.refunded', (s, m) => ['charge.refunded', objects.refundedCharge(s, m)]],
  ['charge.dispute.created', (s, m) => ['charge.dispute.created', objects.dispute(s, m)]],
]

/** 只答复本站这笔付款的读取；其他请求按 Stripe 的 404 返回 */
function stripeApi(
  s: Site,
  invoice: unknown,
  marker: Marker,
  { remoteMarker, remoteLines }: { remoteMarker?: Marker; remoteLines?: unknown[] },
) {
  return vi.fn<typeof fetch>(async (input) => {
    const url = new URL(String(input))
    const list = (data: unknown[]) => ({
      object: 'list',
      data,
      has_more: false,
      url: url.pathname,
    })
    const invoicePayment = {
      id: 'inpay_test',
      object: 'invoice_payment',
      invoice: s.invoice,
      status: 'paid',
      payment: { type: 'payment_intent', payment_intent: s.payment },
      status_transitions: { paid_at: created, canceled_at: null },
    }
    const renewal = activeType === 'invoice.paid'
    const replies: Record<string, unknown> = {
      [`/v1/payment_intents/${s.payment}`]: {
        id: s.payment,
        object: 'payment_intent',
        status: 'succeeded',
        amount_received: 1000,
        currency: 'usd',
        customer: s.customer,
        metadata: {},
        latest_charge: {
          id: `ch_${s.payment}`,
          object: 'charge',
          paid: true,
          captured: true,
          disputed: false,
          amount_refunded: 0,
          created,
          payment_intent: s.payment,
        },
      },
      '/v1/invoice_payments': list(renewal ? [invoicePayment] : []),
      [`/v1/invoices/${s.invoice}`]: invoice,
      ...(remoteLines && { [`/v1/invoices/${s.invoice}/lines`]: list(remoteLines) }),
      '/v1/checkout/sessions': list([objects.session(s, marker)]),
      '/v1/refunds': list(objects.refundedCharge(s, {}).refunds.data),
      ...(remoteMarker && {
        [`/v1/subscriptions/${s.sub}`]: objects.subscription(s, remoteMarker),
      }),
    }
    const body = replies[url.pathname]
    return body
      ? Response.json(body)
      : Response.json(
          { error: { type: 'invalid_request_error', code: 'resource_missing', message: 'none' } },
          { status: 404 },
        )
  })
}
let activeType = ''

async function signed(event: unknown) {
  const body = JSON.stringify(event)
  const timestamp = Math.floor(Date.now() / 1000)
  const encoder = new TextEncoder()
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const digest = await crypto.subtle.sign('HMAC', key, encoder.encode(`${timestamp}.${body}`))
  const signature = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0'))
  return new Request('https://example.test/api/billing/webhooks/stripe', {
    method: 'POST',
    headers: { 'stripe-signature': `t=${timestamp},v1=${signature.join('')}` },
    body,
  })
}
const eventIds: string[] = []
async function deliver(
  s: Site,
  [type, object]: Delivery,
  options: {
    appId?: string | null
    db?: Database
    lookupDb?: Database
    eventId?: string
    /** Stripe 上订阅当前的元数据；不给时订阅读不到 */
    remoteMarker?: Marker
    /** 通知只带第一页发票行时，Stripe 上的全部行 */
    remoteLines?: unknown[]
    request?: (request: Request) => Request
  } = {},
) {
  const eventId = options.eventId ?? `evt_${newId()}`
  eventIds.push(eventId)
  activeType = type
  const metadata = (object.metadata ?? {}) as Marker
  const marker =
    object.object === 'invoice'
      ? (object as ReturnType<typeof objects.invoice>).parent.subscription_details.metadata
      : metadata
  const invoice = object.object === 'invoice' ? object : objects.invoice(s, marker)
  const api = stripeApi(s, invoice, marker, options)
  const runtime = createPaymentRuntime(
    {
      PAYMENT_MODE: 'test',
      STRIPE_SECRET_KEY: 'sk_test_offline_only',
      STRIPE_WEBHOOK_SECRET: secret,
    },
    ['stripe'],
    {
      appId: options.appId === undefined ? OWN : options.appId,
      db: options.lookupDb ?? options.db ?? db,
      fetch: api,
    },
  )
  const send = vi.fn(async (_message: unknown) => {})
  const request = await signed({
    id: eventId,
    object: 'event',
    type,
    created,
    api_version: '2026-09-30.endive',
    livemode: false,
    data: { object },
  })
  const response = await handleBillingWebhook(options.request?.(request) ?? request, 'stripe', {
    db: options.db ?? db,
    providers: runtime.providers,
    queue: { send },
    subscriptionCreditGraceHours: 24,
  })
  const [row] =
    await db.$client`select status, error from webhook_event where provider_event_id=${eventId}`
  return {
    eventId,
    status: response.status,
    row: row ? { status: String(row.status), error: row.error as string | null } : null,
    messages: send.mock.calls.length,
    stripeCalls: api.mock.calls.length,
  }
}
const TABLES = [
  'webhook_event',
  'audit_log',
  'payment',
  'payment_refund',
  'refund_request',
  'purchase',
  'subscription',
  'billing_customer',
  'billing_compensation',
  'credit_grant',
  'credit_ledger',
  'credit_debt',
]
async function counts() {
  const result: Record<string, number> = {}
  for (const table of TABLES) {
    const [row] = await db.$client.unsafe(`select count(*)::int as n from ${table}`)
    result[table] = Number(row?.n)
  }
  return result
}
/** 本站账务现状，不含随机编号，便于两次运行互相比较 */
async function books(s: Site) {
  const q = db.$client
  return {
    subscriptions:
      await q`select status, past_due_since is not null as past_due from subscription where workspace_id=${s.ws}`.then(
        (rows) => rows.map((r) => ({ ...r })),
      ),
    payments:
      await q`select kind, status, refunded_amount from payment where workspace_id=${s.ws}`.then(
        (rows) => rows.map((r) => ({ ...r })),
      ),
    purchases: await q`select status from purchase where workspace_id=${s.ws}`.then((rows) =>
      rows.map((r) => ({ ...r })),
    ),
    credits: await q`select amount, status from credit_grant where workspace_id=${s.ws}`.then(
      (rows) => rows.map((r) => ({ ...r })),
    ),
    customers:
      await q`select count(*)::int as n from billing_customer where workspace_id=${s.ws}`.then(
        (rows) => Number(rows[0]?.n),
      ),
  }
}

const logs: Record<string, unknown>[] = []
beforeEach(() => {
  logs.length = 0
  for (const level of ['log', 'warn', 'error'] as const)
    vi.spyOn(console, level).mockImplementation((line) => {
      try {
        logs.push(JSON.parse(String(line)))
      } catch {}
    })
})
afterEach(async () => {
  vi.restoreAllMocks()
  const ws = sites.map((s) => s.ws)
  const q = db.$client
  for (const table of [
    'credit_ledger',
    'credit_grant',
    'credit_debt',
    'billing_compensation',
    'refund_request',
    'payment_refund',
    'payment',
    'purchase',
    'subscription',
    'billing_customer',
  ])
    await q`delete from ${q(table)} where workspace_id in ${q(ws)}`
  await migrator.$client`delete from audit_log where workspace_id in ${migrator.$client(ws)} or target_id in ${migrator.$client(sites.flatMap((s) => [s.sub, s.order]))}`
  if (eventIds.length) await q`delete from webhook_event where provider_event_id in ${q(eventIds)}`
  await q`delete from member where organization_id in ${q(ws)}`
  await q`delete from organization where id in ${q(ws)}`
  await q`delete from "user" where id in ${q(sites.map((s) => s.user))}`
  await q`delete from plan_price where plan_id in ${q(sites.map((s) => s.plan))}`
  await q`delete from plan where id in ${q(sites.map((s) => s.plan))}`
  sites.length = 0
  eventIds.length = 0
})
afterAll(() => Promise.all([db.$client.end(), migrator.$client.end()]))

const foreign = (): Marker => ({
  app: OTHER,
  workspaceId: newId(),
  planPriceId: newId(),
  userId: newId(),
})

describe('明确标着别的站、本站没有记录', () => {
  // 争议不在其中：本站按争议编号留的记录只在审计里，没有索引可查，一律照原流程
  const ignored = deliveries.filter(([name]) => name !== 'charge.dispute.created')
  it.each(ignored)('%s：返回成功，不写库、不发消息、不读 Stripe', async (_name, build) => {
    const s = site()
    const before = await counts()
    const result = await deliver(s, build(s, foreign()))
    expect(result).toMatchObject({ status: 200, row: null, messages: 0, stripeCalls: 0 })
    expect(await counts()).toEqual(before)
    expect(logs).toEqual([
      {
        level: 'info',
        event: 'billing.webhook_foreign',
        provider: 'stripe',
        eventType: build(s, {})[0],
        providerEventId: result.eventId,
        app: OTHER,
      },
    ])
  })

  it('验签不过的照旧拒绝，不看标记', async () => {
    const s = site()
    const before = await counts()
    const result = await deliver(s, ['invoice.payment_failed', objects.invoice(s, foreign())], {
      request: (request) => new Request(request, { headers: { 'stripe-signature': 't=1,v1=00' } }),
    })
    expect(result).toMatchObject({ status: 400, row: null })
    expect(await counts()).toEqual(before)
  })
})

/** 没设标识时不判断归属，等同原流程：两次用各自全新的编号和相同的起始数据 */
async function sameAsOriginal(seed: (s: Site) => Promise<unknown>, build: (s: Site) => Delivery) {
  const run = async (appId: string | null) => {
    const s = site()
    await seed(s)
    const delivery = build(s)
    const { eventId: _eventId, ...result } = await deliver(s, delivery, { appId })
    return { ...result, books: await books(s) }
  }
  const judged = await run(OWN)
  expect(judged).toEqual(await run(null))
  expect(logs.filter((line) => line.event === 'billing.webhook_foreign')).toEqual([])
  return judged
}

describe('标着别的站，但本站有对应记录', () => {
  it('续费扣款失败仍把本站订阅改成逾期', async () => {
    const result = await sameAsOriginal(seedSubscription, (s) => [
      'invoice.payment_failed',
      objects.invoice(s, foreign()),
    ])
    expect(result).toMatchObject({ status: 200, row: { status: 'processed' } })
    expect(result.books.subscriptions).toEqual([{ status: 'past_due', past_due: true }])
  })
  it('续费付款照常入账发积分', async () => {
    const result = await sameAsOriginal(seedSubscription, (s) => [
      'invoice.paid',
      objects.invoice(s, foreign()),
    ])
    expect(result).toMatchObject({ status: 200, row: { status: 'processed' } })
    expect(result.books.payments).toMatchObject([{ kind: 'renewal', status: 'succeeded' }])
    expect(result.books.credits).toMatchObject([{ amount: 10 }])
  })
  it('订阅取消照常生效', async () => {
    const result = await sameAsOriginal(seedSubscription, (s) => [
      'customer.subscription.deleted',
      objects.subscription(s, foreign(), 'canceled'),
    ])
    expect(result.books.subscriptions).toMatchObject([{ status: 'canceled' }])
  })
  it.each(['checkout.session.completed', 'checkout.session.async_payment_succeeded'])(
    '待入账的购买收到 %s 照常核对',
    async (type) => {
      const own = (s: Site) => ({
        app: OTHER,
        workspaceId: s.ws,
        planPriceId: s.price,
        userId: s.user,
      })
      const result = await sameAsOriginal(
        (s) => seedPurchase(s, 'pending'),
        (s) => [type, objects.session(s, own(s))],
      )
      expect(result).toMatchObject({ status: 200, row: { status: 'processed' } })
      expect(result.books.purchases).toEqual([{ status: 'paid' }])
      expect(result.books.credits).toMatchObject([{ amount: 10 }])
    },
  )
  it('退款和争议照常记到本站付款上', async () => {
    const refunded = await sameAsOriginal(seedPayment, (s) => [
      'charge.refunded',
      objects.refundedCharge(s, foreign()),
    ])
    expect(refunded.books.payments).toMatchObject([{ status: 'refunded', refunded_amount: 1000 }])
    const disputed = await sameAsOriginal(seedPayment, (s) => [
      'charge.dispute.created',
      objects.dispute(s, foreign()),
    ])
    expect(disputed.books.payments).toMatchObject([{ status: 'disputed' }])
  })

  // 每一行只留一条能对上的记录，其余编号本站都没有：任何一条命中都不能忽略
  const records: [string, (s: Site) => Promise<unknown>, (s: Site) => Delivery][] = [
    [
      'billing_customer',
      async (s) => {
        await seedSpace(s)
        await db.$client`insert into billing_customer(id,workspace_id,provider,provider_customer_id) values(${newId()},${s.ws},'stripe',${s.customer})`
      },
      (s) => ['customer.subscription.updated', objects.subscription(s, foreign())],
    ],
    [
      'purchase',
      (s) => seedPurchase(s, 'pending'),
      (s) => ['checkout.session.completed', objects.session(s, foreign())],
    ],
    [
      'subscription',
      seedSubscription,
      (s) => ['checkout.session.completed', objects.session(s, foreign(), 'subscription')],
    ],
    [
      'payment',
      seedPayment,
      (s) => [
        'checkout.session.completed',
        { ...objects.session(s, foreign()), id: `cs_test_${newId()}` },
      ],
    ],
    [
      'payment_refund',
      async (s) => {
        const payment = await seedPayment(s)
        await db.$client`insert into payment_refund(id,workspace_id,payment_id,provider,provider_refund_id,amount,currency) values(${newId()},${s.ws},${payment},'stripe',${s.refund},1000,'USD')`
      },
      (s) => [
        'charge.refunded',
        { ...objects.refundedCharge(s, foreign()), payment_intent: `pi_${newId()}` },
      ],
    ],
    [
      'refund_request',
      async (s) => {
        const payment = await seedPayment(s)
        await db.$client`insert into refund_request(id,workspace_id,user_id,payment_id,reason,status,provider_refund_id) values(${newId()},${s.ws},${s.user},${payment},'fixture','approved',${s.refund})`
      },
      (s) => [
        'charge.refunded',
        { ...objects.refundedCharge(s, foreign()), payment_intent: `pi_${newId()}` },
      ],
    ],
    ...(['subscription', 'payment', 'payment_refund'] as const).map(
      (kind): [string, (s: Site) => Promise<unknown>, (s: Site) => Delivery] => [
        `billing_compensation ${kind}`,
        async (s) => {
          await seedSpace(s)
          const payload = {
            provider: 'stripe',
            providerSubscriptionId: kind === 'subscription' ? s.sub : 'sub_unrelated',
            planId: s.plan,
            planPriceId: s.price,
            winnerSubscriptionId: newId(),
            payment: { providerPaymentId: kind === 'payment' ? s.payment : 'pi_unrelated' },
          }
          await db.$client.unsafe(
            `insert into billing_compensation(id,workspace_id,key,payload,status,provider_refund_id) values($1,$2,$3,$4::text::jsonb,'completed',$5)`,
            [
              newId(),
              s.ws,
              newId(),
              JSON.stringify(payload),
              kind === 'payment_refund' ? s.refund : null,
            ],
          )
        },
        (s) =>
          kind === 'subscription'
            ? ['customer.subscription.updated', objects.subscription(s, foreign())]
            : ['charge.refunded', objects.refundedCharge(s, foreign())],
      ],
    ),
    [
      'organization',
      seedSpace,
      (s) => ['invoice.payment_failed', objects.invoice(s, { app: OTHER, workspaceId: s.ws })],
    ],
    [
      'deleted organization',
      async (s) => {
        await seedSpace(s)
        await db.$client`update organization set deleted_at=now() where id=${s.ws}`
      },
      (s) => ['charge.refunded', objects.refundedCharge(s, { app: OTHER, workspaceId: s.ws })],
    ],
  ]
  it.each(records)('只对得上 %s：照原流程处理', async (_name, seed, build) => {
    await sameAsOriginal(seed, build)
  })
})

describe('旧标记已经不准，但正文或账上还有本站线索（PR #718 审查）', () => {
  const old = 'old-site'
  const local = (s: Site, app: string): Marker => ({
    app,
    workspaceId: s.ws,
    planPriceId: s.price,
    userId: s.user,
  })
  async function seedBuyer(s: Site) {
    await seedSpace(s)
    await seedPlan(s, 'subscription')
  }
  async function seedCustomer(s: Site) {
    await seedSpace(s)
    await db.$client`insert into billing_customer(id,workspace_id,provider,provider_customer_id) values(${newId()},${s.ws},'stripe',${s.customer})`
  }

  it('发票快照是旧标记、发票行标着本站：首笔续费照常入账发积分', async () => {
    const s = site()
    await seedBuyer(s)
    const invoice = objects.invoice(s, { app: old })
    Object.assign(invoice.lines.data[0] ?? {}, { metadata: local(s, OWN) })
    const result = await deliver(s, ['invoice.paid', invoice], { remoteMarker: local(s, OWN) })
    expect(result).toMatchObject({ status: 200, row: { status: 'processed' } })
    const state = await books(s)
    expect(state.payments).toMatchObject([{ kind: 'renewal', status: 'succeeded' }])
    expect(state.credits).toMatchObject([{ amount: 10 }])
  })
  /** 别的站加进来的一次性附加项，不属于发票的主订阅 */
  const addOn = (s: Site) => ({
    ...objects.invoice(s, {}).lines.data[0],
    id: `il_${newId()}`,
    amount: 0,
    parent: {
      type: 'invoice_item_details',
      invoice_item_details: { invoice_item: 'ii_test', subscription: null, proration: false },
    },
    metadata: foreign(),
  })
  // 订阅和客户都还没入库，只有 Stripe 上的订阅能说明是本站的
  it.each([
    ['只有附加项标着别的站', {}, false],
    ['没有快照标记，本站的行在下一页', {}, true],
    ['快照是旧标记，本站的行在下一页', foreign(), true],
  ])('发票%s：首笔续费照常入账发积分', async (_name, snapshot, paged) => {
    const s = site()
    await seedBuyer(s)
    const invoice = objects.invoice(s, snapshot)
    const ownLine = { ...invoice.lines.data[0], metadata: paged ? local(s, OWN) : {} }
    const lines = [addOn(s), ownLine]
    const delivery: Delivery = [
      'invoice.paid',
      {
        ...invoice,
        lines: { ...invoice.lines, has_more: paged, data: paged ? lines.slice(0, 1) : lines },
      },
    ]
    const result = await deliver(s, delivery, {
      remoteMarker: local(s, OWN),
      remoteLines: lines,
    })
    expect(result).toMatchObject({ status: 200, row: { status: 'processed' } })
    const state = await books(s)
    expect(state.payments).toMatchObject([{ kind: 'renewal', status: 'succeeded' }])
    expect(state.credits).toMatchObject([{ amount: 10 }])
  })
  it.each(['old app', 'no app'])('正文带着本站空间（%s），订阅还没入库：照常入账', async (kind) => {
    const s = site()
    await seedBuyer(s)
    const { app: _app, ...unmarked } = local(s, old)
    const marker = kind === 'old app' ? local(s, old) : unmarked
    const result = await deliver(s, ['invoice.paid', objects.invoice(s, marker)], {
      remoteMarker: marker,
    })
    expect(result).toMatchObject({ status: 200, row: { status: 'processed' } })
    expect((await books(s)).payments).toMatchObject([{ kind: 'renewal', status: 'succeeded' }])
  })
  it.each(['with', 'without'])(
    '退款先于付款提交（%s refund list）：先报错，付款提交后重投补记退款',
    async (kind) => {
      const s = site()
      const purchase = await seedPurchase(s, 'paid')
      const { refunds, ...charge } = objects.refundedCharge(s, { app: old })
      const delivery: Delivery = [
        'charge.refunded',
        kind === 'with' ? { ...charge, refunds } : charge,
      ]
      const eventId = `evt_${newId()}`
      const signal = () => {
        let resolve = () => {}
        const promise = new Promise<void>((done) => {
          resolve = done
        })
        return { promise, resolve }
      }
      const [inserted, commit] = [signal(), signal()]
      const writer = migrator.$client.begin(async (tx) => {
        await tx`insert into payment(id,workspace_id,provider,provider_payment_id,purchase_id,plan_price_id,kind,amount,currency,paid_at) values(${newId()},${s.ws},'stripe',${s.payment},${purchase},${s.price},'one_time',1000,'USD',now())`
        inserted.resolve()
        await commit.promise
      })
      let first: Awaited<ReturnType<typeof deliver>>
      try {
        await Promise.race([inserted.promise, writer])
        first = await deliver(s, delivery, { eventId })
      } finally {
        commit.resolve()
        await writer
      }
      expect(first).toMatchObject({ status: 500, row: { status: 'failed' } })
      expect(await deliver(s, delivery, { eventId })).toMatchObject({
        status: 200,
        row: { status: 'processed' },
      })
      expect((await books(s)).payments).toMatchObject([
        { status: 'refunded', refunded_amount: 1000 },
      ])
    },
  )
  it('发票里的客户是本站客户：照原流程报错重投', async () => {
    const result = await sameAsOriginal(seedCustomer, (s) => [
      'invoice.payment_failed',
      objects.invoice(s, foreign()),
    ])
    expect(result).toMatchObject({ status: 500, row: { status: 'failed' } })
  })
  it('争议展开的扣款里是本站客户：照原流程报错重投', async () => {
    const result = await sameAsOriginal(seedCustomer, (s) => {
      const dispute = objects.dispute(s, foreign())
      const charge = {
        id: dispute.charge,
        object: 'charge',
        customer: s.customer,
        payment_intent: s.payment,
      }
      return ['charge.dispute.created', { ...dispute, charge }]
    })
    expect(result).toMatchObject({ status: 500, row: { status: 'failed' } })
  })
  it.each(['other payment', 'payment row gone'])(
    '争议编号在本站审计里（%s）：照原流程报错重投',
    async (kind) => {
      const result = await sameAsOriginal(
        async (s) => {
          const payment = await seedPayment(s)
          const meta = JSON.stringify({ providerDisputeId: `du_${s.payment}` })
          await migrator.$client`insert into audit_log(id,workspace_id,action,target_type,target_id,meta) values(${newId()},${s.ws},'billing.payment_disputed','payment',${payment},${meta}::text::jsonb)`
          if (kind === 'payment row gone') await db.$client`delete from payment where id=${payment}`
        },
        (s) => {
          const dispute = objects.dispute(s, foreign())
          return [
            'charge.dispute.created',
            kind === 'other payment' ? { ...dispute, payment_intent: `pi_${newId()}` } : dispute,
          ]
        },
      )
      expect(result).toMatchObject({ status: 500, row: { status: 'failed' } })
    },
  )
})

describe('认不出是不是别的站', () => {
  // 每行只有一处可疑，空间编号等其余条件都满足，避免靠别的条件碰巧通过
  const { app: _app, ...unmarked } = foreign()
  const { workspaceId: _workspaceId, ...unplaced } = foreign()
  const markers: [string, Marker, string | null][] = [
    ['没有标记', unmarked, OWN],
    ['空标记', { ...unmarked, app: '' }, OWN],
    ['标记不合格式', { ...unmarked, app: 'Other_Site' }, OWN],
    ['标记过长', { ...unmarked, app: 'a'.repeat(17) }, OWN],
    ['本站标记', { ...unmarked, app: OWN }, OWN],
    ['别的站标记但没有空间编号', unplaced, OWN],
    ['别的站标记但空间编号不合格式', { ...unplaced, workspaceId: 'not-a-uuid' }, OWN],
    ['本站没设标识', foreign(), null],
  ]
  // 本站没有记录时原流程登记失败并让平台重投
  for (const [name, marker, appId] of markers)
    it.each(deliveries)(`${name}，%s：照原流程登记`, async (_delivery, build) => {
      const run = async (site_: Site, runAppId: string | null) => {
        const { eventId: _eventId, ...result } = await deliver(site_, build(site_, marker), {
          appId: runAppId,
        })
        return result
      }
      const result = await run(site(), appId)
      expect(result).toEqual(await run(site(), null))
      expect(result.status === 200 && result.row === null).toBe(false)
      expect(logs.some((line) => line.event === 'billing.webhook_foreign')).toBe(false)
    })
  it.each(markers)('%s，本站有订阅：续费扣款失败照常改成逾期', async (_name, marker, appId) => {
    const s = site()
    await seedSubscription(s)
    const result = await deliver(s, ['invoice.payment_failed', objects.invoice(s, marker)], {
      appId,
    })
    expect(result).toMatchObject({ status: 200, row: { status: 'processed' } })
    expect((await books(s)).subscriptions).toEqual([{ status: 'past_due', past_due: true }])
  })
})

describe('查本站记录失败', () => {
  it('不返回成功；恢复后重投，别的站的照常忽略，本站的照常处理', async () => {
    const refused = createAdminTestDb('refused')
    try {
      const [theirs, ours] = [site(), site()]
      await seedSubscription(ours)
      const before = await counts()
      const bodies = new Map<Site, Delivery>()
      // 平台重投的是同一编号、同一正文
      const redeliver = (s: Site) =>
        deliver(s, bodies.get(s) as Delivery, { eventId: `evt_${s.sub}` })
      for (const s of [theirs, ours]) {
        const delivery: Delivery = ['invoice.payment_failed', objects.invoice(s, foreign())]
        bodies.set(s, delivery)
        // 整个库连不上，和只有这次查询失败，都不能应答成功
        for (const broken of [{ db: refused }, { lookupDb: refused }]) {
          const failed = await deliver(s, delivery, { ...broken, eventId: `evt_${s.sub}` })
          expect(failed).toMatchObject({ status: 500, row: null, messages: 0 })
        }
      }
      expect(await counts()).toEqual(before)
      expect(logs.every((line) => line.event === 'billing.webhook_failed')).toBe(true)
      expect(await redeliver(theirs)).toMatchObject({ status: 200, row: null })
      expect(await redeliver(ours)).toMatchObject({ status: 200, row: { status: 'processed' } })
      expect((await books(ours)).subscriptions).toEqual([{ status: 'past_due', past_due: true }])
    } finally {
      await refused.$client.end({ timeout: 0 })
    }
  })
})

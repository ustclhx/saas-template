import { env } from 'cloudflare:workers'
import {
  analyticsDelivery,
  createDb,
  member,
  organization,
  payment,
  plan,
  planPrice,
  purchase,
  user,
  userAttribution,
} from '@saas/db'
import { eq } from 'drizzle-orm'
import { afterAll, afterEach, expect, it, vi } from 'vitest'
import { deliverServerAnalytics } from '../src/notifications/analytics.ts'

// 消费者的查询必须对得上真实表结构：付款 → 套餐、空间 → 所有者 → 首触归因。
const db = createDb(env.HYPERDRIVE)
const id = () => crypto.randomUUID()
const target = {
  appUrl: 'https://own.example',
  site: {
    domain: 'own-staging',
    origin: 'https://plausible.example',
    scriptUrl: 'https://plausible.example/js/script.manual.js',
    eventUrl: 'https://plausible.example/api/event',
  },
}

afterEach(() => {
  vi.unstubAllGlobals()
})
afterAll(() => db.$client.end())

async function paidWorkspace(
  signupHost: string | null = null,
  account: { testAccount?: boolean; role?: string } = {},
) {
  const ws = id()
  const key = `analytics-${ws}`
  await db.insert(user).values({
    id: ws,
    name: 'Payer',
    email: `${ws}@analytics.example.test`,
    locale: 'zh',
    ...account,
  })
  await db.insert(organization).values({ id: ws, name: 'Payer', slug: ws })
  await db.insert(member).values({ id: id(), userId: ws, organizationId: ws, role: 'owner' })
  await db.insert(userAttribution).values({
    userId: ws,
    source: 'chatgpt',
    landingPath: '/guides/x',
    device: 'mobile',
    firstSeenAt: new Date(),
    signupHost,
  })
  const planId = id()
  const priceId = id()
  await db.insert(plan).values({
    id: planId,
    key,
    name: 'Pro',
    type: 'credit_pack',
    credits: 10,
    features: {} as never,
    // 夹具停用：同一隔离库随后跑 e2e 时不进入公开定价目录（消费者按 id 关联，不看 active）
    active: false,
  })
  await db.insert(planPrice).values({
    id: priceId,
    planId,
    provider: 'stripe',
    providerPriceId: key,
    amount: 1999,
    currency: 'USD',
    active: false,
  })
  const purchaseId = id()
  await db.insert(purchase).values({
    id: purchaseId,
    workspaceId: ws,
    userId: ws,
    planId,
    planPriceId: priceId,
    provider: 'stripe',
    providerOrderId: key,
    amount: 1999,
    currency: 'USD',
    status: 'paid',
  })
  await db.insert(payment).values({
    workspaceId: ws,
    purchaseId,
    provider: 'stripe',
    providerPaymentId: key,
    planPriceId: priceId,
    kind: 'one_time',
    amount: 1999,
    currency: 'USD',
    paidAt: new Date(),
    status: 'succeeded',
  })
  return { ws, key }
}

it('付款事件读取真实归因与套餐，并发与重复投递只发送一次', async () => {
  const fetchMock = vi.fn(async () => new Response('ok', { status: 202 }))
  vi.stubGlobal('fetch', fetchMock)
  const { ws, key } = await paidWorkspace()
  const event = { event: 'payment_success', provider: 'stripe', providerPaymentId: key } as const
  // 并发到达的重复回调也只发送一次。
  await Promise.all([
    deliverServerAnalytics(db, target, event),
    deliverServerAnalytics(db, target, event),
  ])
  await deliverServerAnalytics(db, target, event)
  expect(fetchMock).toHaveBeenCalledTimes(1)
  const init = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1]
  expect(JSON.parse(String(init.body))).toMatchObject({
    name: 'payment_success',
    domain: 'own-staging',
    props: {
      source: 'chatgpt',
      landing_path: '/guides/x',
      locale: 'zh',
      plan: key,
      device: 'mobile',
    },
    revenue: { currency: 'USD', amount: '19.99' },
  })
  expect(
    await db
      .select()
      .from(analyticsDelivery)
      .where(eq(analyticsDelivery.eventKey, `payment_success:stripe:${key}`)),
  ).toHaveLength(1)
  expect(
    await db.select().from(userAttribution).where(eq(userAttribution.userId, ws)),
  ).toHaveLength(1)
})

it('多站付款读取真实归因行的 signup_host，归到注册时所在的 site', async () => {
  const fetchMock = vi.fn(async () => new Response('ok', { status: 202 }))
  vi.stubGlobal('fetch', fetchMock)
  const { key } = await paidWorkspace('arcanumber.com')
  const multi = {
    appUrl: 'https://ganjiday.com',
    site: {
      ...target.site,
      domain: '',
      sites: { 'ganjiday.com': 'ganjiday.com', 'arcanumber.com': 'arcanumber.com' },
    },
  }
  await deliverServerAnalytics(db, multi, {
    event: 'payment_success',
    provider: 'stripe',
    providerPaymentId: key,
  })
  const init = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1]
  expect(JSON.parse(String(init.body))).toMatchObject({
    domain: 'arcanumber.com',
    url: 'https://arcanumber.com/app/billing',
  })
})

it('个人空间没有成员行、团队多个所有者同时加入时，按统计用的代表所有者归因', async () => {
  const fetchMock = vi.fn(async () => new Response('ok', { status: 202 }))
  vi.stubGlobal('fetch', fetchMock)
  const sent = async (key: string) => {
    fetchMock.mockClear()
    await deliverServerAnalytics(db, target, {
      event: 'payment_success',
      provider: 'stripe',
      providerPaymentId: key,
    })
    const init = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1]
    return JSON.parse(String(init.body)).props.source
  }
  const removed = await paidWorkspace()
  await db.update(organization).set({ isPersonal: true }).where(eq(organization.id, removed.ws))
  await db.delete(member).where(eq(member.organizationId, removed.ws))
  expect(await sent(removed.key)).toBe('chatgpt')

  const team = await paidWorkspace()
  const other = id()
  await db
    .insert(user)
    .values({ id: other, name: 'Co-owner', email: `${other}@analytics.example.test` })
  const joined = new Date('2026-01-01T00:00:00Z')
  await db.update(member).set({ createdAt: joined }).where(eq(member.organizationId, team.ws))
  // 同时加入时取成员行 ID 较小的一位：给后加的所有者一个更大的成员行 ID
  const [first] = await db
    .select({ id: member.id })
    .from(member)
    .where(eq(member.organizationId, team.ws))
  let later = id()
  while (later < String(first?.id)) later = id()
  await db
    .insert(member)
    .values({ id: later, userId: other, organizationId: team.ws, role: 'owner', createdAt: joined })
  expect(await sent(team.key)).toBe('chatgpt')
})

// exclude-test-accounts-from-metrics 决策 6：测试账号与管理员的注册、付款事件不发，也不占投递位
it.each([
  ['标记为测试的账号', { testAccount: true }],
  ['平台管理员账号', { role: 'user,admin' }],
])('%s的注册与付款事件不发送、不写投递记录', async (_label, account) => {
  const fetchMock = vi.fn(async () => new Response('ok', { status: 202 }))
  vi.stubGlobal('fetch', fetchMock)
  const { ws, key } = await paidWorkspace(null, account)
  await deliverServerAnalytics(db, target, {
    event: 'payment_success',
    provider: 'stripe',
    providerPaymentId: key,
  })
  await deliverServerAnalytics(db, target, { event: 'sign_up', userId: ws })
  expect(fetchMock).not.toHaveBeenCalled()
  for (const eventKey of [`payment_success:stripe:${key}`, `sign_up:${ws}`])
    expect(
      await db.select().from(analyticsDelivery).where(eq(analyticsDelivery.eventKey, eventKey)),
    ).toHaveLength(0)
})

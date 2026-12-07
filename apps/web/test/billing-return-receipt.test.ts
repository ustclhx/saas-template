import { newId } from '@saas/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  checkoutReceived,
  stripeCheckoutSubscription,
} from '../src/features/billing/customer-data.ts'
import { createAdminTestDb } from './admin-test-resources.ts'

const db = createAdminTestDb()
const userId = newId()
const [ws, other] = [newId(), newId()]
const plan = newId(),
  price = newId()
const webhookIds: string[] = []
const features =
  '{"models":[],"maxConcurrentTasks":1,"maxSeats":1,"storageGb":1,"publicApi":false,"priorityQueue":false,"watermark":false}'

async function webhook(
  type: string,
  object: Record<string, unknown>,
  status = 'processed',
  receivedAt = 'now()',
) {
  const id = newId()
  webhookIds.push(id)
  await db.$client.unsafe(
    `insert into webhook_event(id,provider,provider_event_id,type,payload,status,received_at) values($1,'stripe',$2,$3,$4::jsonb,$5,${receivedAt})`,
    [id, `evt_${id}`, type, JSON.stringify({ id, type, data: { object } }), status],
  )
}

beforeAll(async () => {
  await db.$client`insert into "user"(id,name,email) values(${userId},'Buyer',${`${userId}@return.example`})`
  for (const space of [ws, other])
    await db.$client`insert into organization(id,name,slug) values(${space},'Return',${space})`
  await db.$client`insert into plan(id,key,name,type,credits,features) values(${plan},${plan},'Fixture','subscription',10,${features}::jsonb)`
  await db.$client`insert into plan_price(id,plan_id,provider,provider_price_id,interval,amount,currency) values(${price},${plan},'stripe',${price},'month',1000,'USD')`
  // 积分包：本空间一笔已入账、一笔待入账；另一空间一笔已入账
  for (const [space, order, status] of [
    [ws, 'cs_paid', 'paid'],
    [ws, 'cs_pending', 'pending'],
    [other, 'cs_other', 'paid'],
  ] as const)
    await db.$client`insert into purchase(id,workspace_id,user_id,plan_id,plan_price_id,provider,provider_order_id,status,amount,currency) values(${newId()},${space},${userId},${plan},${price},'stripe',${order},${status},1000,'USD')`
  // 订阅：本空间 sub_paid 已有首笔付款，sub_unpaid 只建了关联；另一空间 sub_other 已付款；PayPal I-PAID 已付款
  // 每个空间只能有一条会续费的订阅：其余写成已取消，不影响「有没有付款」的判断
  for (const [space, provider, subId, paid, status] of [
    [ws, 'stripe', 'sub_paid', true, 'active'],
    [ws, 'stripe', 'sub_unpaid', false, 'canceled'],
    [other, 'stripe', 'sub_other', true, 'active'],
    [ws, 'paypal', 'I-PAID', true, 'canceled'],
  ] as const) {
    const id = newId()
    await db.$client`insert into subscription(id,workspace_id,plan_id,plan_price_id,provider,provider_subscription_id,status,last_event_at) values(${id},${space},${plan},${price},${provider},${subId},${status},now())`
    if (paid)
      await db.$client`insert into payment(id,workspace_id,provider,provider_payment_id,subscription_id,kind,amount,currency,paid_at) values(${newId()},${space},${provider},${newId()},${id},'initial',1000,'USD',now())`
  }
  await webhook('checkout.session.completed', { id: 'cs_sub_paid', subscription: 'sub_paid' })
  await webhook('checkout.session.completed', { id: 'cs_sub_unpaid', subscription: 'sub_unpaid' })
  await webhook('checkout.session.completed', { id: 'cs_sub_other', subscription: 'sub_other' })
  await webhook(
    'checkout.session.completed',
    { id: 'cs_failed', subscription: 'sub_paid' },
    'failed',
  )
  await webhook(
    'checkout.session.completed',
    { id: 'cs_old', subscription: 'sub_paid' },
    'processed',
    "now() - interval '2 days'",
  )
})

afterAll(async () => {
  await db.$client`delete from payment where workspace_id in ${db.$client([ws, other])}`
  await db.$client`delete from purchase where workspace_id in ${db.$client([ws, other])}`
  await db.$client`delete from subscription where workspace_id in ${db.$client([ws, other])}`
  await db.$client`delete from plan_price where plan_id=${plan}`
  await db.$client`delete from plan where id=${plan}`
  if (webhookIds.length)
    await db.$client`delete from webhook_event where id in ${db.$client(webhookIds)}`
  await db.$client`delete from organization where id in ${db.$client([ws, other])}`
  await db.$client`delete from "user" where id=${userId}`
  await db.$client.end()
})

describe('付款回跳页按这一笔查是否入账', () => {
  const received = (input: Parameters<typeof checkoutReceived>[2]) =>
    checkoutReceived(db, ws, input)
  it('积分包：按结账编号查本空间的购买记录，待入账为否，别的空间的不算', async () => {
    expect(await received({ provider: 'stripe', providerRef: 'cs_paid' })).toBe(true)
    expect(await received({ provider: 'stripe', providerRef: 'cs_pending' })).toBe(false)
    expect(await received({ provider: 'stripe', providerRef: 'cs_other' })).toBe(false)
    expect(await received({ provider: 'stripe', providerRef: 'cs_missing' })).toBe(false)
  })
  it('Stripe 订阅：结账通知已处理、订阅在本空间且有付款才算到账', async () => {
    expect(await received({ provider: 'stripe', providerRef: 'cs_sub_paid' })).toBe(true)
    expect(await received({ provider: 'stripe', providerRef: 'cs_sub_unpaid' })).toBe(false)
    expect(await received({ provider: 'stripe', providerRef: 'cs_sub_other' })).toBe(false)
    expect(await received({ provider: 'stripe', providerRef: 'cs_failed' })).toBe(false)
    expect(await received({ provider: 'stripe', providerRef: 'cs_old' })).toBe(false)
  })
  it('PayPal 订阅：按回跳带的订阅编号查', async () => {
    expect(await received({ provider: 'paypal', subscriptionId: 'I-PAID' })).toBe(true)
    expect(await received({ provider: 'paypal', subscriptionId: 'I-MISSING' })).toBe(false)
  })
  it('Stripe 混传：未匹配的结账编号配上本空间已付款订阅，也不算到账（Stripe 不接受订阅编号）', async () => {
    expect(
      await received({
        provider: 'stripe',
        providerRef: 'cs_missing',
        subscriptionId: 'sub_paid',
      } as never),
    ).toBe(false)
  })
  it('按结账编号找 Stripe 订阅：生产生成的查询与绑定参数在一万条通知上走新索引', async () => {
    // 有代表性的固定数据：各类通知一万条（其中少量 Stripe 结账完成），统计信息更新后再看计划
    const bulk = newId()
    await db.$client`insert into webhook_event(id,provider,provider_event_id,type,payload,status,received_at)
      select gen_random_uuid(), case when n % 3 = 0 then 'paypal' else 'stripe' end, ${bulk} || '-' || n,
        case when n % 50 = 0 then 'checkout.session.completed' when n % 2 = 0 then 'invoice.paid' else 'customer.subscription.updated' end,
        jsonb_build_object('id', 'evt_' || n, 'data', jsonb_build_object('object', jsonb_build_object('id', 'cs_bulk_' || n, 'subscription', 'sub_bulk_' || n))),
        'processed', now() - (n || ' minutes')::interval
      from generate_series(1, 10000) n`
    try {
      await db.$client`analyze webhook_event`
      const query = stripeCheckoutSubscription(db, 'cs_sub_paid').toSQL()
      const plan = await db.$client.unsafe(
        `explain (format json) ${query.sql}`,
        query.params as never[],
      )
      expect(JSON.stringify(plan)).toContain('webhook_event_stripe_checkout_session_idx')
      expect((await stripeCheckoutSubscription(db, 'cs_sub_paid'))[0]?.subscription).toBe(
        'sub_paid',
      )
    } finally {
      await db.$client`delete from webhook_event where provider_event_id like ${`${bulk}-%`}`
    }
  })
})

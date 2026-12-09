import { getCreditBalance, reconcileWorkspaceCredits } from '@saas/credits'
import { newId } from '@saas/shared'
import { afterAll, describe, expect, it } from 'vitest'
// 录制的 PayPal 退款回调（packages/billing 适配器测试同一份）
import recordedPayPalRefund from '../../../packages/billing/src/paypal/fixtures/recorded/card-refund-event.json' with {
  type: 'json',
}
import { runAdminAction } from '../src/features/admin/action.ts'
import { adjustAdminCredits, creditAdjustmentInput } from '../src/features/admin/credits.ts'
import {
  listAdminPayments,
  listAdminPurchases,
  listAdminRefunds,
  listAdminSubscriptions,
  listAdminWebhooks,
} from '../src/features/billing/admin-data.ts'
import { createAdminTestDb } from './admin-test-resources.ts'
import { deleteStepUpSessions, type StepUpSession, stepUpSession } from './step-up-fixtures.ts'

const db = createAdminTestDb()
const migrator = createAdminTestDb('migrator')
const adminId = newId()
const spaces = [newId(), newId()]
/** 本地编号与平台编号互不相同的空间（PayPal 退款回调、按本地付款编号搜索、各排序列） */
const distinct = { workspaceId: newId(), userId: newId() }
const plans: string[] = []
const webhookIds: string[] = []
const context = {
  db,
  admin: { id: adminId },
  ip: '203.0.113.7',
  session: undefined as StepUpSession | undefined,
}
let initialized = false
async function fixture() {
  if (initialized) return
  await db.$client`insert into "user"(id,name,email,role) values(${adminId},'Admin',${`${adminId}@admin-billing.example`},'admin')`
  context.session = await stepUpSession(db, adminId)
  for (const ws of spaces) {
    await db.$client`insert into organization(id,name,slug) values(${ws},'Admin billing',${ws})`
    const plan = newId(),
      price = newId(),
      order = newId(),
      paid = newId(),
      sub = newId()
    plans.push(plan)
    await db.$client`insert into plan(id,key,name,type,credits,features) values(${plan},${plan},'Fixture','credit_pack',100,'{"models":[],"maxConcurrentTasks":1,"maxSeats":1,"storageGb":1,"publicApi":false,"priorityQueue":false,"watermark":false}'::jsonb)`
    await db.$client`insert into plan_price(id,plan_id,provider,provider_price_id,amount,currency) values(${price},${plan},'stripe',${price},1234,'USD')`
    await db.$client`insert into purchase(id,workspace_id,user_id,plan_id,plan_price_id,provider,provider_order_id,status,amount,currency) values(${order},${ws},${adminId},${plan},${price},'stripe',${order},'paid',1234,'USD')`
    await db.$client`insert into payment(id,workspace_id,provider,provider_payment_id,purchase_id,kind,amount,currency,paid_at) values(${paid},${ws},'stripe',${paid},${order},'one_time',1234,'USD',now())`
    await db.$client`insert into subscription(id,workspace_id,plan_id,plan_price_id,provider,provider_subscription_id,status,last_event_at) values(${sub},${ws},${plan},${price},'stripe',${sub},'active',now())`
    await db.$client`insert into refund_request(id,workspace_id,user_id,payment_id,reason) values(${newId()},${ws},${adminId},${paid},'Fixture refund')`
    const payloads = [
      { provider: 'stripe', payload: { data: { object: { metadata: { workspaceId: ws } } } } },
      { provider: 'stripe', payload: { data: { object: { payment_intent: paid } } } },
      { provider: 'stripe', payload: { data: { object: { id: sub } } } },
      { provider: 'stripe', payload: { data: { object: { id: order } } } },
      {
        provider: 'paypal',
        payload: { resource: { custom_id: JSON.stringify([1, ws, price, adminId]) } },
      },
    ]
    for (const item of payloads) {
      const id = newId()
      webhookIds.push(id)
      await db.$client`insert into webhook_event(id,provider,provider_event_id,type,payload,status) values(${id},${item.provider},${id},'fixture',${JSON.stringify(item.payload)}::jsonb,'failed')`
    }
  }
  const unknown = newId()
  webhookIds.push(unknown)
  await db.$client`insert into webhook_event(id,provider,provider_event_id,type,payload) values(${unknown},'stripe',${unknown},'unknown','{}'::jsonb)`
  initialized = true
}

afterAll(async () => {
  await db.$client`delete from refund_request where workspace_id=${distinct.workspaceId}`
  await db.$client`delete from payment where workspace_id=${distinct.workspaceId}`
  await db.$client`delete from purchase where workspace_id=${distinct.workspaceId}`
  await db.$client`delete from subscription where workspace_id=${distinct.workspaceId}`
  await migrator.$client`delete from audit_log where actor_user_id=${adminId}`
  await db.$client`delete from credit_ledger where workspace_id in ${db.$client(spaces)}`
  await db.$client`delete from credit_grant where workspace_id in ${db.$client(spaces)}`
  await db.$client`delete from refund_request where workspace_id in ${db.$client(spaces)}`
  await db.$client`delete from payment where workspace_id in ${db.$client(spaces)}`
  await db.$client`delete from purchase where workspace_id in ${db.$client(spaces)}`
  await db.$client`delete from subscription where workspace_id in ${db.$client(spaces)}`
  if (plans.length) {
    await db.$client`delete from plan_price where plan_id in ${db.$client(plans)}`
    await db.$client`delete from plan where id in ${db.$client(plans)}`
  }
  if (webhookIds.length)
    await db.$client`delete from webhook_event where id in ${db.$client(webhookIds)}`
  await db.$client`delete from organization where id in ${db.$client([...spaces, distinct.workspaceId] as string[])}`
  await deleteStepUpSessions(db)
  await db.$client`delete from "user" where id in ${db.$client([adminId, distinct.userId])}`
  await Promise.all([db.$client.end(), migrator.$client.end()])
})

describe('后台积分调整与账务列表', () => {
  it('并发重复提交只发放一次，原始审计含数量、过期时间、原因与管理员', async () => {
    await fixture()
    const workspaceId = spaces[0] as string
    const input = creditAdjustmentInput.parse({
      kind: 'grant',
      adjustmentId: newId(),
      workspaceId,
      amount: 100,
      expiresAt: new Date(Date.now() + 86400000).toISOString(),
      reason: '服务补偿',
    })
    const results = await Promise.all(
      [0, 1].map(() =>
        runAdminAction(context, 'credits.adjust', (scope) => adjustAdminCredits(scope, input)),
      ),
    )
    expect(results.filter((result) => !result.replayed)).toHaveLength(1)
    expect(await getCreditBalance(db, workspaceId)).toEqual({ available: 100, held: 0, debt: 0 })
    const rows =
      await db.$client`select source_ref,amount,expires_at from credit_grant where workspace_id=${workspaceId}`
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ source_ref: input.adjustmentId, amount: 100 })
    const audits =
      await db.$client`select actor_user_id,ip,meta from audit_log where target_id=${input.adjustmentId} and action='credits.adjust'`
    expect(audits).toHaveLength(1)
    expect(audits[0]).toMatchObject({ actor_user_id: adminId, ip: context.ip, meta: { input } })
    await expect(
      runAdminAction(context, 'credits.adjust', (scope) =>
        adjustAdminCredits(scope, { ...input, workspaceId: spaces[1] as string }),
      ),
    ).rejects.toMatchObject({ code: 'ADJUSTMENT_ID_CONFLICT' })
    expect(await reconcileWorkspaceCredits(db, workspaceId)).toMatchObject({ consistent: true })
  })

  it('收回指定批次重复调整一次生效，并保留余额与对账不变式', async () => {
    await fixture()
    const workspaceId = spaces[1] as string
    const input = creditAdjustmentInput.parse({
      kind: 'grant',
      adjustmentId: newId(),
      workspaceId,
      amount: 20,
      expiresAt: null,
      reason: '测试补偿',
    })
    await runAdminAction(context, 'credits.adjust', (scope) => adjustAdminCredits(scope, input))
    const [batch] =
      await db.$client`select id from credit_grant where source_ref=${input.adjustmentId}`
    const revoke = creditAdjustmentInput.parse({
      kind: 'revoke',
      adjustmentId: newId(),
      workspaceId,
      grantId: batch?.id,
      reason: '撤回误发',
    })
    const results = await Promise.all(
      [0, 1].map(() =>
        runAdminAction(context, 'credits.adjust', (scope) => adjustAdminCredits(scope, revoke)),
      ),
    )
    expect(results.filter((result) => !result.replayed)).toHaveLength(1)
    expect(await getCreditBalance(db, workspaceId)).toEqual({ available: 0, held: 0, debt: 0 })
    expect(await reconcileWorkspaceCredits(db, workspaceId)).toMatchObject({
      consistent: true,
      difference: 0,
    })
  })

  it.each([
    ['listAdminSubscriptions', listAdminSubscriptions],
    ['listAdminPurchases', listAdminPurchases],
    ['listAdminPayments', listAdminPayments],
    ['listAdminRefunds', listAdminRefunds],
  ] as const)('%s 按空间筛选发生在服务端分页之前', async (_name, list) => {
    await fixture()
    for (const workspaceId of spaces) {
      const result = await list(db, { workspaceId, offset: 0 })
      expect(result.rows).toHaveLength(1)
      expect(result.rows[0]?.workspaceId).toBe(workspaceId)
      expect(result.hasMore).toBe(false)
      expect((await list(db, { workspaceId, offset: 1 })).rows).toHaveLength(0)
    }
  })

  it('回调按 Stripe 元数据、账务 ID 和 PayPal custom_id 关联空间，并排除未关联事件', async () => {
    await fixture()
    for (let i = 0; i < spaces.length; i++) {
      const filtered = await listAdminWebhooks(db, { workspaceId: spaces[i], offset: 0 })
      expect(filtered.rows.map((row) => row.id).sort()).toEqual(
        webhookIds.slice(i * 5, i * 5 + 5).sort(),
      )
      expect(
        (await listAdminWebhooks(db, { workspaceId: spaces[i], offset: 5 })).rows,
      ).toHaveLength(0)
    }
    expect(
      (await listAdminWebhooks(db, { offset: 0 })).rows.some((row) => row.id === webhookIds.at(-1)),
    ).toBe(true)
  })

  it('回调按载荷里的付款、订单编号带出付款人邮箱，对不上时为空', async () => {
    await fixture()
    const email = `${adminId}@admin-billing.example`
    const rows = (await listAdminWebhooks(db, { workspaceId: spaces[0], offset: 0 })).rows
    const byId = new Map(rows.map((row) => [row.id, row.payerEmail]))
    const [metadata, payment, subscription, order, paypal] = webhookIds.slice(0, 5)
    expect(byId.get(payment ?? '')).toBe(email)
    expect(byId.get(order ?? '')).toBe(email)
    // 订阅按空间所有者取邮箱，夹具空间没有成员；只有元数据的回调对不上账务
    expect(byId.get(subscription ?? '')).toBeNull()
    expect(byId.get(metadata ?? '')).toBeNull()
    expect(byId.get(paypal ?? '')).toBeNull()
  })

  it('本地编号与平台编号不同时：PayPal 退款回调带出付款人，退款按本地付款编号搜到，各时间金额列可排序', async () => {
    await fixture()
    const { workspaceId, userId } = distinct
    const email = `${userId}@admin-billing-distinct.example`
    await db.$client`insert into "user"(id,name,email) values(${userId},'Payer',${email})`
    await db.$client`insert into organization(id,name,slug) values(${workspaceId},'Distinct',${workspaceId})`
    const plan = plans[0] as string
    const [found] = await db.$client`select id from plan_price where plan_id=${plan}`
    const price = String(found?.id)
    const captureId = `CAPTURE${userId.replaceAll('-', '').slice(0, 12).toUpperCase()}`
    const purchases = [newId(), newId()]
    const payments = [newId(), newId()]
    for (const [i, id] of purchases.entries())
      await db.$client`insert into purchase(id,workspace_id,user_id,plan_id,plan_price_id,provider,provider_order_id,status,amount,currency,paid_at) values(${id},${workspaceId},${userId},${plan},${price},'paypal',${`ORDER-${id}`},'paid',${1000 + i},'USD',${new Date(Date.UTC(2026, 0, 2 - i)).toISOString()})`
    // 第一笔是 PayPal 收款（平台编号 captureId），已退款金额较小；第二笔退得多
    for (const [i, id] of payments.entries())
      await db.$client`insert into payment(id,workspace_id,provider,provider_payment_id,purchase_id,kind,amount,currency,paid_at,refunded_amount,status) values(${id},${workspaceId},'paypal',${i === 0 ? captureId : `CAPTURE-${id}`},${String(purchases[i])},'one_time',1000,'USD',now(),${i === 0 ? 100 : 900},'partially_refunded')`
    const request = newId()
    await db.$client`insert into refund_request(id,workspace_id,user_id,payment_id,reason) values(${request},${workspaceId},${userId},${String(payments[0])},'Distinct ids')`
    const subscriptions = [newId(), newId()]
    for (const [i, id] of subscriptions.entries())
      await db.$client`insert into subscription(id,workspace_id,plan_id,plan_price_id,provider,provider_subscription_id,status,last_event_at,current_period_start,current_period_end) values(${id},${workspaceId},${plan},${price},'paypal',${`I-${id}`},${i === 0 ? 'active' : 'canceled'},now(),${new Date(Date.UTC(2026, 0, 1 + i)).toISOString()},${new Date(Date.UTC(2026, 1, 10 - i)).toISOString()})`

    // 录制的 PayPal 退款回调：付款编号只在 resource.links 里 rel=up 的 href 路径末尾
    const payload = JSON.parse(
      JSON.stringify(recordedPayPalRefund).replaceAll('14549073EE7057637', captureId),
    ) as { resource: { links: { href: string }[] } }
    expect(JSON.stringify(payload)).not.toContain(`"${captureId}"`)
    const refundEvent = newId()
    webhookIds.push(refundEvent)
    await db.$client`insert into webhook_event(id,provider,provider_event_id,type,payload,status) values(${refundEvent},'paypal',${refundEvent},'PAYMENT.CAPTURE.REFUNDED',${JSON.stringify(payload)}::jsonb,'processed')`

    const event = (await listAdminWebhooks(db, { offset: 0, q: email })).rows
    expect(event.map((row) => row.id)).toEqual([refundEvent])
    expect(event[0]).toMatchObject({ payerEmail: email, payerWorkspaceId: workspaceId })
    expect((await listAdminWebhooks(db, { offset: 0, q: payments[0] })).rows[0]?.id).toBe(
      refundEvent,
    )
    expect(
      (await listAdminWebhooks(db, { offset: 0, workspaceId })).rows.map((row) => row.id),
    ).toEqual([refundEvent])

    // 退款审核：付款列表上的本地付款编号（与平台编号不同）与平台编号都能搜到
    for (const q of [payments[0], captureId])
      expect((await listAdminRefunds(db, { offset: 0, q })).rows.map((row) => row.id)).toEqual([
        request,
      ])

    const ids = async <T extends { id: string }>(rows: Promise<{ rows: T[] }>) =>
      (await rows).rows.map((row) => row.id)
    expect(
      await ids(listAdminPayments(db, { offset: 0, workspaceId, sort: 'refunded.desc' })),
    ).toEqual([payments[1], payments[0]])
    expect(
      await ids(listAdminPayments(db, { offset: 0, workspaceId, sort: 'refunded.asc' })),
    ).toEqual([payments[0], payments[1]])
    expect(await ids(listAdminPurchases(db, { offset: 0, workspaceId, sort: 'paid.asc' }))).toEqual(
      [purchases[1], purchases[0]],
    )
    expect(
      await ids(listAdminSubscriptions(db, { offset: 0, workspaceId, sort: 'start.desc' })),
    ).toEqual([subscriptions[1], subscriptions[0]])
    expect(
      await ids(listAdminSubscriptions(db, { offset: 0, workspaceId, sort: 'end.desc' })),
    ).toEqual([subscriptions[0], subscriptions[1]])
  })
})

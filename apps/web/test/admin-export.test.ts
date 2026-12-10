// 后台列表的付款人邮箱、搜索、排序与导出表格（admin-charts-console 任务 1.5）
import { newId } from '@saas/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { resolveAdminLocale } from '../src/features/admin/admin-locale.ts'
import { buildAdminExport, csvCell } from '../src/features/admin/export.server.ts'
import { ADMIN_EXPORT_LIMIT, EXPORT_TRUNCATED_HEADER } from '../src/features/admin/list.ts'
import { listAdminUsers } from '../src/features/admin/users.ts'
import {
  listAdminPayments,
  listAdminPurchases,
  listAdminRefunds,
  listAdminSubscriptions,
  listAdminWebhooks,
} from '../src/features/billing/admin-data.ts'
import { m } from '../src/paraglide-admin/messages.js'
import { templateConfig } from '../src/server/template-config.ts'
import { createAdminTestDb } from './admin-test-resources.ts'

const db = createAdminTestDb()
const fixture = newId()
const adminId = newId()
const payerId = newId()
const formulaId = newId()
const workspaceId = newId()
const bulkWorkspaceId = newId()
const planId = newId()
const priceId = newId()
const bigPriceId = newId()
const bigSubscriptionId = newId()
const webhookId = newId()
const purchases = [newId(), newId()]
const payments = [newId(), newId()]
const subscriptionId = newId()
const payerEmail = `payer.${fixture}@export.test`
const context = { db, admin: { id: adminId }, ip: '203.0.113.9' }

beforeAll(async () => {
  const sql = db.$client
  await sql`insert into "user" (id,name,email,role) values (${adminId},'Admin',${`admin.${fixture}@export.test`},'admin')`
  await sql`insert into "user" (id,name,email,created_at) values (${payerId},'Payer',${payerEmail},'2004-01-01T00:00:00Z')`
  await sql`insert into "user" (id,name,email,created_at) values (${formulaId},'=1+1',${`formula.${fixture}@export.test`},'2004-01-02T00:00:00Z')`
  for (const id of [workspaceId, bulkWorkspaceId])
    await sql`insert into organization (id,name,slug) values (${id},'Export',${id})`
  await sql`insert into member (id,organization_id,user_id,role) values (${newId()},${workspaceId},${payerId},'owner')`
  await sql`insert into plan (id,key,name,type,credits,features) values (${planId},${planId},'Export','credit_pack',1,'{}')`
  await sql`insert into plan_price (id,plan_id,provider,provider_price_id,amount,currency) values (${priceId},${planId},'stripe',${priceId},500,'USD')`
  for (const [index, id] of purchases.entries()) {
    const amount = index === 0 ? 500 : 900
    await sql`insert into purchase (id,workspace_id,user_id,plan_id,plan_price_id,provider,provider_order_id,status,amount,currency,created_at)
      values (${id},${workspaceId},${payerId},${planId},${priceId},'stripe',${id},${index === 0 ? 'paid' : 'pending'},${amount},'USD',${`2004-02-0${index + 1}T00:00:00Z`})`
    await sql`insert into payment (id,workspace_id,provider,provider_payment_id,purchase_id,kind,amount,currency,paid_at)
      values (${payments[index] ?? ''},${workspaceId},'stripe',${`pi_${fixture}_${index}`},${id},'one_time',${amount},'USD',${`2004-02-0${index + 1}T00:00:00Z`})`
  }
  await sql`insert into plan_price (id,plan_id,provider,provider_price_id,amount,currency) values (${bigPriceId},${planId},'stripe',${bigPriceId},1500,'USD')`
  // 金额高的订阅先创建：按金额排序与按时间排序结果不同
  await sql`insert into subscription (id,workspace_id,plan_id,plan_price_id,provider,provider_subscription_id,status,last_event_at,created_at) values (${bigSubscriptionId},${workspaceId},${planId},${bigPriceId},'stripe',${bigSubscriptionId},'canceled',now(),'2004-01-01T00:00:00Z')`
  await sql`insert into subscription (id,workspace_id,plan_id,plan_price_id,provider,provider_subscription_id,status,last_event_at) values (${subscriptionId},${workspaceId},${planId},${priceId},'stripe',${subscriptionId},'canceled',now())`
  // 退款列表显示的金额：第一条未填申请金额（剩余可退 500），第二条申请 100（原付款 900）
  await sql`insert into refund_request (id,workspace_id,user_id,payment_id,reason) values (${newId()},${workspaceId},${payerId},${payments[0] ?? ''},'Export')`
  await sql`insert into refund_request (id,workspace_id,user_id,payment_id,reason,requested_amount) values (${newId()},${workspaceId},${payerId},${payments[1] ?? ''},'Export',100)`
  // 回调载荷只带平台付款编号，不带空间编号
  await sql`insert into webhook_event (id,provider,provider_event_id,type,payload) values (${webhookId},'stripe',${webhookId},'fixture',${JSON.stringify({ data: { object: { id: `pi_${fixture}_0` } } })}::jsonb)`
  // 导出上限：多一行
  await sql`insert into purchase (id,workspace_id,user_id,plan_id,plan_price_id,provider,provider_order_id,status,amount,currency)
    select gen_random_uuid(),${bulkWorkspaceId},${payerId},${planId},${priceId},'stripe',${`${fixture}-`} || n,'paid',100,'USD'
    from generate_series(1, ${ADMIN_EXPORT_LIMIT + 1}) n`
})

afterAll(async () => {
  const sql = createAdminTestDb('migrator').$client
  const spaces = [workspaceId, bulkWorkspaceId]
  await sql`delete from audit_log where actor_user_id=${adminId}`
  await sql`delete from webhook_event where id=${webhookId}`
  await sql`delete from refund_request where workspace_id in ${sql(spaces)}`
  await sql`delete from payment where workspace_id in ${sql(spaces)}`
  await sql`delete from purchase where workspace_id in ${sql(spaces)}`
  await sql`delete from subscription where workspace_id in ${sql(spaces)}`
  await sql`delete from plan_price where id in ${sql([priceId, bigPriceId])}`
  await sql`delete from plan where id=${planId}`
  await sql`delete from member where organization_id in ${sql(spaces)}`
  await sql`delete from organization where id in ${sql(spaces)}`
  await sql`delete from "user" where id in ${sql([adminId, payerId, formulaId])}`
})

describe.skipIf(!templateConfig.billing.enabled)('后台账务列表的付款人与搜索排序', () => {
  it('按付款人邮箱搜到付款、订阅与退款，行里带付款人邮箱和时间', async () => {
    const q = `payer.${fixture}`
    const found = await listAdminPayments(db, { offset: 0, q })
    expect(found.rows.map((row) => row.id).sort()).toEqual([...payments].sort())
    expect(found.rows[0]).toMatchObject({ payerEmail, paidAt: expect.any(Date) })
    expect(
      (await listAdminSubscriptions(db, { offset: 0, q, sort: 'time.desc' })).rows,
    ).toMatchObject([
      { id: subscriptionId, payerEmail, amount: 500, currency: 'USD' },
      { id: bigSubscriptionId, payerEmail, amount: 1500 },
    ])
    expect((await listAdminRefunds(db, { offset: 0, q, status: 'pending' })).rows).toMatchObject([
      { payerEmail, createdAt: expect.any(Date) },
      { payerEmail, createdAt: expect.any(Date) },
    ])
    // 平台订单号精确匹配；通配符按字面处理
    expect((await listAdminPayments(db, { offset: 0, q: `pi_${fixture}_1` })).rows).toMatchObject([
      { id: payments[1] },
    ])
    expect((await listAdminPayments(db, { offset: 0, q: '%' })).rows.length).toBeLessThanOrEqual(50)
  })

  it('时间与金额排序，一次性购买可按状态筛选', async () => {
    const base = { offset: 0, workspaceId }
    const ids = async (sort: 'time.asc' | 'time.desc' | 'amount.asc' | 'amount.desc') =>
      (await listAdminPurchases(db, { ...base, sort })).rows.map((row) => row.id)
    expect(await ids('time.asc')).toEqual(purchases)
    expect(await ids('time.desc')).toEqual([...purchases].reverse())
    expect(await ids('amount.desc')).toEqual([purchases[1], purchases[0]])
    expect((await listAdminPurchases(db, { ...base, status: 'paid' })).rows).toMatchObject([
      { id: purchases[0], payerEmail, createdAt: expect.any(Date) },
    ])
    // 订阅按每期价格、退款按列表上的退款金额排序
    expect(
      (await listAdminSubscriptions(db, { ...base, sort: 'amount.desc' })).rows.map(
        (row) => row.id,
      ),
    ).toEqual([bigSubscriptionId, subscriptionId])
    expect(
      (await listAdminRefunds(db, { ...base, sort: 'amount.asc' })).rows.map(
        (row) => row.paymentId,
      ),
    ).toEqual([payments[1], payments[0]])
  })

  it('回调按本地或平台订单号、付款人邮箱经本地账务关联搜到', async () => {
    const ids = async (q: string) =>
      (await listAdminWebhooks(db, { offset: 0, q })).rows.map((row) => row.id)
    expect(await ids(`pi_${fixture}_0`)).toEqual([webhookId])
    // 列表里显示的本地付款编号也能搜到，沿平台编号关联回调
    expect(await ids(payments[0] ?? '')).toEqual([webhookId])
    expect(await ids(`payer.${fixture}`)).toEqual([webhookId])
    expect(await ids(`nobody.${fixture}`)).toEqual([])
  })

  it('导出超过上限时只出上限行并在响应头写明，带 BOM，写一条不含内容的操作记录', async () => {
    const response = await buildAdminExport(
      context,
      'purchases',
      new URLSearchParams({ q: bulkWorkspaceId }),
      'en',
    )
    expect(response.headers.get(EXPORT_TRUNCATED_HEADER)).toBe(String(ADMIN_EXPORT_LIMIT))
    expect(response.headers.get('content-type')).toBe('text/csv; charset=utf-8')
    const bytes = new Uint8Array(await response.arrayBuffer())
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf])
    const lines = new TextDecoder().decode(bytes).trimEnd().split('\r\n')
    expect(lines).toHaveLength(ADMIN_EXPORT_LIMIT + 1)
    const audits = await db.$client<{ meta: Record<string, unknown> }[]>`
      select meta from audit_log where actor_user_id=${adminId} and action='admin.export'`
    expect(audits).toEqual([
      {
        meta: { filter: { q: bulkWorkspaceId }, rows: ADMIN_EXPORT_LIMIT, truncated: true },
      },
    ])
  })
})

describe('导出单元格转义', () => {
  it('半角与全角公式开头、前置空白与控制字符、制表符、回车与换行开头都加单引号', () => {
    for (const value of [
      '=1+1',
      '+1',
      '-1',
      '@SUM(A1)',
      '＝1+1',
      '＋1',
      '－1',
      '＠x',
      ' =1',
      '\u0001=1',
    ])
      expect(csvCell(value).replace(/^"/, '')).toMatch(/^'/)
    expect(csvCell('\tx')).toBe("'\tx")
    expect(csvCell('\rx')).toBe(`"'\rx"`)
    expect(csvCell('\nx')).toBe(`"'\nx"`)
    // 普通文本、中间的符号与空值不变
    for (const value of ['Alice', 'a=b', '1-2', '', '中文']) expect(csvCell(value)).toBe(value)
    expect(csvCell(null)).toBe('')
  })
})

describe('用户列表与导出', () => {
  it('注册时间排序，导出时公式开头的单元格被转义', async () => {
    const q = `.${fixture}@export.test`
    const asc = await listAdminUsers(db, { offset: 0, q, sort: 'time.asc' })
    expect(asc.rows.map((row) => row.id).slice(0, 2)).toEqual([payerId, formulaId])
    const response = await buildAdminExport(
      context,
      'users',
      new URLSearchParams({ q: `formula.${fixture}` }),
      'en',
    )
    expect(response.headers.get(EXPORT_TRUNCATED_HEADER)).toBeNull()
    const text = await response.text()
    // 时间按后台时区（母版 Asia/Shanghai）导出：UTC 零点是北京 08:00
    expect(text).toContain(`${formulaId},formula.${fixture}@export.test,'=1+1,2004-01-02 08:00`)
    const [audit] = await db.$client<{ meta: unknown }[]>`
      select meta from audit_log where actor_user_id=${adminId} and target_id='users'`
    expect(JSON.stringify(audit?.meta)).not.toContain('=1+1')
    // 列表的测试账号筛选同样作用于导出
    const onlyTest = await buildAdminExport(
      context,
      'users',
      new URLSearchParams({ q: `formula.${fixture}`, test: 'only' }),
      'en',
    )
    expect(await onlyTest.text()).not.toContain(formulaId)
  })

  it('浏览器语言为中文时表头按后台中文生成，与运行时全局语言无关', async () => {
    const locale = resolveAdminLocale(new Headers({ 'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8' }))
    const response = await buildAdminExport(
      context,
      'users',
      new URLSearchParams({ q: `formula.${fixture}` }),
      locale,
    )
    const [header] = (await response.text()).replace(/^\uFEFF/, '').split('\r\n')
    const zh = { locale: 'zh' } as const
    expect(header).toBe(
      [
        m.admin_id({}, zh),
        m.admin_email({}, zh),
        m.admin_name({}, zh),
        m.admin_joined({}, zh),
      ].join(','),
    )
    expect(m.admin_email({}, zh)).not.toBe(m.admin_email({}, { locale: 'en' }))
  })
})

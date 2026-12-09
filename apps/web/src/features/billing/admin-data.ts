import {
  creditGrant,
  type Database,
  payment,
  planPrice,
  purchase,
  refundRequest,
  type SubscriptionStatus,
  subscription,
  user,
  webhookEvent,
} from '@saas/db'
import { type AnyColumn, and, asc, desc, eq, ilike, inArray, or, type SQL, sql } from 'drizzle-orm'
import { ADMIN_PAGE_SIZE, type AdminSort } from '../admin/list.ts'

export interface BillingListInput {
  offset: number
  /** 精确的空间编号（MCP 与测试沿用） */
  workspaceId?: string | undefined
  /** 付款人邮箱（包含）、订单号（平台或本地编号）或空间编号 */
  q?: string | undefined
  sort?: AdminSort | undefined
  /** 单次读取上限，默认一页；导出时放宽 */
  limit?: number | undefined
}
const pageResult = <T>(rows: T[], limit = ADMIN_PAGE_SIZE) => ({
  rows: rows.slice(0, limit),
  hasMore: rows.length > limit,
})
const limitOf = (data: BillingListInput) => data.limit ?? ADMIN_PAGE_SIZE

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** ilike 的包含匹配：转义通配符，用户输入的 % 与 _ 按字面匹配 */
const contains = (text: string) => `%${text.replace(/[\\%_]/g, (char) => `\\${char}`)}%`

/**
 * 空间所有者的邮箱（多个所有者时取最早加入的一位），与概况付款人口径一致。
 * 子查询里的列全部写明表名：单表查询时 drizzle 会省略列的表名，与子查询的同名列冲突。
 */
export const ownerEmail = (outer: 'payment' | 'subscription') =>
  sql<
    string | null
  >`(select "u"."email" from "member" "m" join "user" "u" on "u"."id" = "m"."user_id"
    where "m"."organization_id" = ${sql.raw(`"${outer}"."workspace_id"`)} and "m"."role" = 'owner'
    order by "m"."created_at", "m"."id" limit 1)`

/** 付款的付款人邮箱：一次性按下单用户，订阅按空间所有者（packages/db 的 netPayers 同一口径） */
const paymentPayerEmail = sql<string | null>`coalesce(
  (select "pu_u"."email" from "purchase" "pu" join "user" "pu_u" on "pu_u"."id" = "pu"."user_id"
    where "pu"."id" = "payment"."purchase_id"),
  ${ownerEmail('payment')})`

/** 搜索条件：编号精确匹配本地 ID、空间或平台订单号，其余按付款人邮箱包含匹配 */
function searchWhere(
  q: string | undefined,
  columns: { id: AnyColumn; workspaceId: AnyColumn; providerId?: AnyColumn; email: SQL },
): SQL | undefined {
  const text = q?.trim()
  if (!text) return undefined
  return or(
    ...(UUID.test(text) ? [eq(columns.id, text), eq(columns.workspaceId, text)] : []),
    ...(columns.providerId ? [eq(columns.providerId, text)] : []),
    ilike(columns.email, contains(text)),
  )
}

/** 排序：时间或金额（列表上显示的那个金额），同值再按编号，保证分页稳定 */
function orderOf(
  sort: AdminSort | undefined,
  time: AnyColumn,
  id: AnyColumn,
  amount?: AnyColumn | SQL,
) {
  const [key, direction] = (sort ?? 'time.desc').split('.') as ['time' | 'amount', 'asc' | 'desc']
  const by = direction === 'asc' ? asc : desc
  const column = key === 'amount' && amount ? amount : time
  return [by(column), by(id)]
}

export async function listAdminPayments(
  db: Database,
  data: BillingListInput & {
    status?: 'succeeded' | 'refunded' | 'partially_refunded' | 'disputed' | undefined
  },
) {
  const rows = await db
    .select({
      id: payment.id,
      workspaceId: payment.workspaceId,
      provider: payment.provider,
      amount: payment.amount,
      refundedAmount: payment.refundedAmount,
      currency: payment.currency,
      status: payment.status,
      kind: payment.kind,
      payerEmail: paymentPayerEmail,
      paidAt: payment.paidAt,
      createdAt: payment.createdAt,
    })
    // biome-ignore lint/plugin: Fresh platform-admin middleware authorizes bounded cross-workspace billing reads.
    .from(payment)
    .where(
      and(
        data.workspaceId ? eq(payment.workspaceId, data.workspaceId) : undefined,
        data.status ? eq(payment.status, data.status) : undefined,
        searchWhere(data.q, {
          id: payment.id,
          workspaceId: payment.workspaceId,
          providerId: payment.providerPaymentId,
          email: paymentPayerEmail,
        }),
      ),
    )
    .orderBy(...orderOf(data.sort, payment.paidAt, payment.id, payment.amount))
    .limit(limitOf(data) + 1)
    .offset(data.offset)
  return pageResult(rows, limitOf(data))
}
export async function listAdminSubscriptions(
  db: Database,
  data: BillingListInput & { status?: SubscriptionStatus | undefined },
) {
  const email = ownerEmail('subscription')
  const rows = await db
    .select({
      id: subscription.id,
      workspaceId: subscription.workspaceId,
      provider: subscription.provider,
      status: subscription.status,
      cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
      currentPeriodStart: subscription.currentPeriodStart,
      currentPeriodEnd: subscription.currentPeriodEnd,
      /** 每期价格（当前价格档位） */
      amount: planPrice.amount,
      currency: planPrice.currency,
      payerEmail: email,
      createdAt: subscription.createdAt,
    })
    // biome-ignore lint/plugin: Fresh platform-admin middleware authorizes bounded cross-workspace billing reads, including overlapping subscriptions.
    .from(subscription)
    .innerJoin(planPrice, eq(planPrice.id, subscription.planPriceId))
    .where(
      and(
        data.workspaceId ? eq(subscription.workspaceId, data.workspaceId) : undefined,
        data.status ? eq(subscription.status, data.status) : undefined,
        searchWhere(data.q, {
          id: subscription.id,
          workspaceId: subscription.workspaceId,
          providerId: subscription.providerSubscriptionId,
          email,
        }),
      ),
    )
    .orderBy(...orderOf(data.sort, subscription.createdAt, subscription.id, planPrice.amount))
    .limit(limitOf(data) + 1)
    .offset(data.offset)
  return pageResult(rows, limitOf(data))
}
export async function listAdminPurchases(
  db: Database,
  data: BillingListInput & { status?: 'pending' | 'paid' | 'refunded' | 'failed' | undefined },
) {
  const limit = limitOf(data)
  const rows = await db
    .select({
      id: purchase.id,
      workspaceId: purchase.workspaceId,
      provider: purchase.provider,
      status: purchase.status,
      amount: purchase.amount,
      currency: purchase.currency,
      paidAt: purchase.paidAt,
      payerEmail: user.email,
      createdAt: purchase.createdAt,
    })
    // biome-ignore lint/plugin: Fresh platform-admin middleware authorizes bounded cross-workspace billing reads.
    .from(purchase)
    .innerJoin(user, eq(user.id, purchase.userId))
    .where(
      and(
        data.workspaceId ? eq(purchase.workspaceId, data.workspaceId) : undefined,
        data.status ? eq(purchase.status, data.status) : undefined,
        searchWhere(data.q, {
          id: purchase.id,
          workspaceId: purchase.workspaceId,
          providerId: purchase.providerOrderId,
          email: sql`${user.email}`,
        }),
      ),
    )
    .orderBy(...orderOf(data.sort, purchase.createdAt, purchase.id, purchase.amount))
    .limit(limit + 1)
    .offset(data.offset)
  return pageResult(rows, limit)
}

/**
 * 回调的付款人邮箱：载荷里出现的平台编号（付款、订单、订阅）对上本地账务后取付款人，口径同各订单列表。
 * 只展开本页回调载荷里的字符串值，再按 (provider, 平台编号) 唯一索引查，不扫账务表。
 * 列名全部写明表名（同 ownerEmail 的说明）。
 */
const webhookPayerEmail = sql<string | null>`(
  with ids as (
    select value #>> '{}' as id from jsonb_path_query("webhook_event"."payload", 'strict $.**') as value
    where jsonb_typeof(value) = 'string'
  )
  select email from (
    select ${paymentPayerEmail} as email, 1 as rank from "payment"
      where "payment"."provider" = "webhook_event"."provider"
        and "payment"."provider_payment_id" in (select id from ids)
    union all
    select "wp_u"."email", 2 from "purchase" "wp" join "user" "wp_u" on "wp_u"."id" = "wp"."user_id"
      where "wp"."provider" = "webhook_event"."provider" and "wp"."provider_order_id" in (select id from ids)
    union all
    select ${ownerEmail('subscription')}, 3 from "subscription"
      where "subscription"."provider" = "webhook_event"."provider"
        and "subscription"."provider_subscription_id" in (select id from ids)
  ) found where email is not null order by rank limit 1)`

/**
 * 回调表没有空间列：按已验证载荷中的结账元数据或本地账务的平台 ID 关联，筛选先于分页。
 * 搜索框：空间编号走同一套关联；订单号（本地或平台的付款、订单、订阅编号）与付款人邮箱先找到本地账务，
 * 再按其平台编号关联回调；另可按平台事件编号精确匹配。
 */
export async function listAdminWebhooks(db: Database, data: BillingListInput) {
  const q = data.q?.trim()
  const workspace = data.workspaceId ?? (q && UUID.test(q) ? q : undefined)
  const hasIdentity = (
    id:
      | typeof subscription.providerSubscriptionId
      | typeof payment.providerPaymentId
      | typeof purchase.providerOrderId,
  ) =>
    sql`jsonb_path_exists(${webhookEvent.payload}, '$.** ? (@ == $id)', jsonb_build_object('id', ${id}))`
  const association = workspace
    ? sql`(
    jsonb_path_exists(${webhookEvent.payload}, '$.**.workspaceId ? (@ == $id)', jsonb_build_object('id', ${workspace}::text))
    or jsonb_path_exists(${webhookEvent.payload}, ${`$.**.custom_id ? (@ like_regex "${workspace}" flag "i")`}::jsonpath)
    or exists (select 1 from ${subscription} where ${subscription.workspaceId} = ${workspace} and ${subscription.provider} = ${webhookEvent.provider} and ${hasIdentity(subscription.providerSubscriptionId)})
    or exists (select 1 from ${payment} where ${payment.workspaceId} = ${workspace} and ${payment.provider} = ${webhookEvent.provider} and ${hasIdentity(payment.providerPaymentId)})
    or exists (select 1 from ${purchase} where ${purchase.workspaceId} = ${workspace} and ${purchase.provider} = ${webhookEvent.provider} and ${hasIdentity(purchase.providerOrderId)})
  )`
    : undefined
  const record =
    q && !data.workspaceId
      ? sql`exists (select 1 from (
      select ${payment.provider} as provider, ${payment.providerPaymentId} as provider_id from ${payment}
        where ${payment.providerPaymentId} = ${q} or ${payment.id}::text = ${q} or ${ilike(paymentPayerEmail, contains(q))}
      union all
      select ${purchase.provider}, ${purchase.providerOrderId} from ${purchase}
        join ${user} on ${user.id} = ${purchase.userId}
        where ${purchase.providerOrderId} = ${q} or ${purchase.id}::text = ${q} or ${ilike(user.email, contains(q))}
      union all
      select ${subscription.provider}, ${subscription.providerSubscriptionId} from ${subscription}
        where ${subscription.providerSubscriptionId} = ${q} or ${subscription.id}::text = ${q}
          or ${ilike(ownerEmail('subscription'), contains(q))}
    ) x where x.provider = ${webhookEvent.provider}
      and jsonb_path_exists(${webhookEvent.payload}, '$.** ? (@ == $id)', jsonb_build_object('id', x.provider_id)))`
      : undefined
  const rows = await db
    .select({
      id: webhookEvent.id,
      provider: webhookEvent.provider,
      providerEventId: webhookEvent.providerEventId,
      type: webhookEvent.type,
      status: webhookEvent.status,
      attempts: webhookEvent.attempts,
      receivedAt: webhookEvent.receivedAt,
      payerEmail: webhookPayerEmail,
    })
    .from(webhookEvent)
    .where(
      q && !data.workspaceId
        ? or(association, record, eq(webhookEvent.providerEventId, q))
        : association,
    )
    .orderBy(...orderOf(data.sort, webhookEvent.receivedAt, webhookEvent.id))
    .limit(limitOf(data) + 1)
    .offset(data.offset)
  return pageResult(rows, limitOf(data))
}

export async function listAdminRefunds(
  db: Database,
  data: BillingListInput & {
    status?: 'pending' | 'approved' | 'rejected' | 'refunded' | undefined
  },
) {
  const found = await db
    .select({
      id: refundRequest.id,
      workspaceId: refundRequest.workspaceId,
      reason: refundRequest.reason,
      requestedAmount: refundRequest.requestedAmount,
      approvedAmount: refundRequest.approvedAmount,
      status: refundRequest.status,
      reviewNote: refundRequest.reviewNote,
      reviewerId: refundRequest.reviewerId,
      providerRefundId: refundRequest.providerRefundId,
      paymentId: payment.id,
      provider: payment.provider,
      currency: payment.currency,
      paymentAmount: payment.amount,
      refundedAmount: payment.refundedAmount,
      payerEmail: paymentPayerEmail,
      createdAt: refundRequest.createdAt,
    })
    // biome-ignore lint/plugin: Fresh platform-admin middleware authorizes bounded cross-workspace refund reads.
    .from(refundRequest)
    .innerJoin(
      payment,
      and(
        eq(payment.id, refundRequest.paymentId),
        eq(payment.workspaceId, refundRequest.workspaceId),
      ),
    )
    .where(
      and(
        data.workspaceId ? eq(refundRequest.workspaceId, data.workspaceId) : undefined,
        data.status ? eq(refundRequest.status, data.status) : undefined,
        searchWhere(data.q, {
          id: refundRequest.id,
          workspaceId: refundRequest.workspaceId,
          providerId: payment.providerPaymentId,
          email: paymentPayerEmail,
        }),
      ),
    )
    // 金额排序按列表上的退款金额：已批准金额，其次申请金额，未填写时为剩余可退
    .orderBy(
      ...orderOf(
        data.sort,
        refundRequest.createdAt,
        refundRequest.id,
        sql`coalesce(${refundRequest.approvedAmount}, ${refundRequest.requestedAmount}, ${payment.amount} - ${payment.refundedAmount})`,
      ),
    )
    .limit(limitOf(data) + 1)
    .offset(data.offset)
  const { rows, hasMore } = pageResult(found, limitOf(data))
  const totals = rows.length
    ? await db
        .select({
          paymentId: creditGrant.paymentId,
          original: sql<number>`coalesce(sum(${creditGrant.amount}),0)::int`,
          remaining: sql<number>`coalesce(sum(${creditGrant.remaining}),0)::int`,
        })
        // biome-ignore lint/plugin: Platform-admin reads credit totals only for the bounded page of owned payment references.
        .from(creditGrant)
        .where(
          inArray(
            creditGrant.paymentId,
            rows.map((row) => row.paymentId),
          ),
        )
        .groupBy(creditGrant.paymentId)
    : []
  return {
    rows: rows.map((row) => ({
      ...row,
      remainingRefundable: row.paymentAmount - row.refundedAmount,
      originalCredits: totals.find((t) => t.paymentId === row.paymentId)?.original ?? 0,
      remainingCredits: totals.find((t) => t.paymentId === row.paymentId)?.remaining ?? 0,
    })),
    hasMore,
  }
}

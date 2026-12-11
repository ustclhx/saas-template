import { BILLING_APP_ID_PATTERN } from '@saas/config'
import {
  billingCompensation,
  billingCustomer,
  type Database,
  organization,
  payment,
  paymentRefund,
  purchase,
  refundRequest,
  subscription,
} from '@saas/db'
import { and, eq, inArray, or, sql } from 'drizzle-orm'
import type Stripe from 'stripe'
import { isWorkspaceId } from './metadata.ts'

/** 通知正文里能拿来和本站库核对的编号 */
export interface StripeReferences {
  /** 正文里出现的所有 Stripe 编号（cus_、sub_、pi_ 等），不分类，逐表核对 */
  ids: string[]
  /** 元数据里的空间编号，至少一个 */
  workspaces: string[]
}

/** 任一编号在本站库里有记录就返回 true；查询失败必须抛错，不能当成没有记录。 */
export type StripeLocalRecordLookup = (references: StripeReferences) => Promise<boolean>

/**
 * 可能忽略的通知。争议不在其中：本站按争议编号留的记录只在审计的 meta.providerDisputeId 里，
 * 审计表没有能用上的索引，查它要扫全表；而 Stripe 也不会把付款的标记带到争议上，所以争议一律照原流程。
 */
const IGNORABLE_EVENTS: ReadonlySet<string> = new Set([
  'checkout.session.completed',
  'checkout.session.async_payment_succeeded',
  'customer.subscription.created',
  'customer.subscription.updated',
  'customer.subscription.deleted',
  'invoice.paid',
  'invoice.payment_failed',
  'charge.refunded',
])
const STRIPE_ID = /^[a-z]+_\w{1,250}$/

/** 走完整个正文：发票行、已展开的对象和变更前的值里的元数据与编号都算。 */
function readBody(
  value: unknown,
  found: { ids: Set<string>; metadata: Record<string, unknown>[] },
) {
  if (typeof value === 'string') {
    if (STRIPE_ID.test(value)) found.ids.add(value)
  } else if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      if (key === 'metadata' && child && typeof child === 'object') found.metadata.push(child)
      readBody(child, found)
    }
  }
}

/**
 * 归属只认主对象自己的元数据：会话、订阅、扣款的 metadata，发票则是主订阅的快照。
 * 附加项、展开的对象等其他位置的标记可能属于另一笔业务，不能用来认定。
 */
function ownerMetadata(event: Stripe.Event): unknown {
  const object = event.data.object as Stripe.Checkout.Session | Stripe.Invoice
  return object.object === 'invoice'
    ? object.parent?.subscription_details?.metadata
    : object.metadata
}

/**
 * 同一 Stripe 账户下的几个站都会收到全账户的通知。主对象自带合法的外站 `app` 和空间编号，
 * 且正文其他位置没有本站或不合法的标记时，返回对方标记和正文里的编号，由调用方再查本站记录。
 * 必须有空间编号：只凭标记认不出「本站的退款先于付款入库」「标记是后来补的」这类通知，忽略就不会再重投。
 * 其余情况一律返回 null，照原流程处理。只读正文，不调用 Stripe。
 */
export function readForeignStripeEvent(
  event: Stripe.Event,
  appId: string | null | undefined,
): { app: string; references: StripeReferences } | null {
  if (!appId || !IGNORABLE_EVENTS.has(event.type)) return null
  const isForeign = (app: unknown): app is string =>
    typeof app === 'string' && BILLING_APP_ID_PATTERN.test(app) && app !== appId
  const owner = (ownerMetadata(event) ?? {}) as Record<string, unknown>
  if (!isForeign(owner.app) || !isWorkspaceId(owner.workspaceId)) return null
  // 发票行没有给全，看不到的行可能是本站的
  if ((event.data.object as Partial<Stripe.Invoice>).lines?.has_more) return null

  const found = { ids: new Set<string>(), metadata: [] as Record<string, unknown>[] }
  readBody(event.data, found)
  const values = (key: string) =>
    found.metadata.filter((metadata) => Object.hasOwn(metadata, key)).map((m) => m[key])
  const workspaces = values('workspaceId')
  if (!values('app').every(isForeign) || !workspaces.every(isWorkspaceId)) return null
  return {
    app: owner.app,
    references: { ids: [...found.ids], workspaces: [...new Set(workspaces)] },
  }
}

/** 空间行永久保留（删除只写 deleted_at），所以含已删除的空间，存在即算本站。 */
export function createStripeLocalRecordLookup(db: Database): StripeLocalRecordLookup {
  return async ({ ids, workspaces }) => {
    const payload = billingCompensation.payload
    const hit = { hit: sql`1` }
    const queries = [
      db.select(hit).from(organization).where(inArray(organization.id, workspaces)),
      db
        .select(hit)
        .from(subscription)
        .where(
          and(
            eq(subscription.provider, 'stripe'),
            inArray(subscription.providerSubscriptionId, ids),
          ),
        ),
      db
        .select(hit)
        .from(payment)
        .where(and(eq(payment.provider, 'stripe'), inArray(payment.providerPaymentId, ids))),
      db
        .select(hit)
        .from(purchase)
        .where(and(eq(purchase.provider, 'stripe'), inArray(purchase.providerOrderId, ids))),
      db
        .select(hit)
        .from(billingCustomer)
        .where(
          and(
            eq(billingCustomer.provider, 'stripe'),
            inArray(billingCustomer.providerCustomerId, ids),
          ),
        ),
      db
        .select(hit)
        .from(paymentRefund)
        .where(
          and(eq(paymentRefund.provider, 'stripe'), inArray(paymentRefund.providerRefundId, ids)),
        ),
      db
        .select(hit)
        .from(refundRequest)
        .innerJoin(payment, eq(payment.id, refundRequest.paymentId))
        .where(and(eq(payment.provider, 'stripe'), inArray(refundRequest.providerRefundId, ids))),
      // 竞争订阅回滚后，订阅和付款只留在补偿任务里
      db
        .select(hit)
        .from(billingCompensation)
        .where(
          and(
            sql`${payload}->>'provider' = 'stripe'`,
            or(
              inArray(sql`${payload}->>'providerSubscriptionId'`, ids),
              inArray(sql`${payload}->'payment'->>'providerPaymentId'`, ids),
              inArray(billingCompensation.providerRefundId, ids),
            ),
          ),
        ),
    ]
    for (const query of queries) if ((await query.limit(1)).length) return true
    return false
  }
}

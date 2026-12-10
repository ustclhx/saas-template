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
import { stripeInvoiceSubscription, stripeObjectId } from './snapshots.ts'

/** 通知正文里能和本站库对上的编号；本站不存扣款、发票和争议编号，只能经它们随附的编号核对。 */
export interface StripeReferences {
  customers: string[]
  orders: string[]
  subscriptions: string[]
  payments: string[]
  refunds: string[]
  workspaces: string[]
}

/** 任一编号在本站库里有记录就返回 true；查询失败必须抛错，不能当成没有记录。 */
export type StripeLocalRecordLookup = (references: StripeReferences) => Promise<boolean>

type Id = string | { id: string } | null | undefined
const ids = (...values: Id[]) =>
  values.map((value) => stripeObjectId(value ?? null)).filter((id): id is string => Boolean(id))

/**
 * 同一 Stripe 账户下的几个站都会收到全账户的通知。正文自带合法的 `app` 标记、且标的是别的站时，
 * 返回对方标记和正文里的编号，由调用方再查本站记录；其余情况（没有标记、标记不合格式、标的是本站、
 * 本站没设标识、缺少核对所需的编号、不处理的类型）一律返回 null，照原流程处理。只读正文，不调用 Stripe。
 */
export function readForeignStripeEvent(
  event: Stripe.Event,
  appId: string | null | undefined,
): { app: string; references: StripeReferences } | null {
  if (!appId) return null
  let marked: Stripe.Metadata | null | undefined
  let others: (Stripe.Metadata | null | undefined)[] = []
  const found: Partial<StripeReferences> = {}
  switch (event.type) {
    case 'checkout.session.completed':
    case 'checkout.session.async_payment_succeeded': {
      const session = event.data.object
      marked = session.metadata
      found.orders = ids(session.id)
      found.customers = ids(session.customer)
      found.subscriptions = ids(session.subscription)
      found.payments = ids(session.payment_intent)
      break
    }
    case 'customer.subscription.created':
    case 'customer.subscription.updated':
    case 'customer.subscription.deleted': {
      const remote = event.data.object
      marked = remote.metadata
      found.subscriptions = ids(remote.id)
      found.customers = ids(remote.customer)
      break
    }
    case 'invoice.paid':
    case 'invoice.payment_failed': {
      const invoice = event.data.object
      const subscriptionId = stripeInvoiceSubscription(invoice)
      if (!subscriptionId) return null
      marked = invoice.parent?.subscription_details?.metadata
      others = [invoice.metadata]
      found.subscriptions = [subscriptionId]
      found.customers = ids(invoice.customer)
      found.payments = ids(...(invoice.payments?.data ?? []).map((p) => p.payment?.payment_intent))
      break
    }
    case 'charge.refunded': {
      const charge = event.data.object
      marked = charge.metadata
      found.payments = ids(charge.payment_intent)
      // 本站只按付款编号记账，缺了它就核对不了
      if (!found.payments.length) return null
      found.customers = ids(charge.customer)
      found.refunds = ids(...(charge.refunds?.data ?? []))
      break
    }
    case 'charge.dispute.created': {
      const dispute = event.data.object
      marked = dispute.metadata
      found.payments = ids(dispute.payment_intent)
      if (!found.payments.length) return null
      break
    }
    default:
      return null
  }
  const app = marked?.app
  if (typeof app !== 'string' || !BILLING_APP_ID_PATTERN.test(app) || app === appId) return null
  if (others.some((metadata) => metadata?.app === appId)) return null
  return {
    app,
    references: {
      customers: [],
      orders: [],
      subscriptions: [],
      payments: [],
      refunds: [],
      ...found,
      workspaces: [marked, ...others]
        .map((metadata) => metadata?.workspaceId)
        .filter((id): id is string => isWorkspaceId(id)),
    },
  }
}

/** 空间含已软删除的：删除后仍会收到它的付款、退款和取消通知。 */
export function createStripeLocalRecordLookup(db: Database): StripeLocalRecordLookup {
  return async ({ customers, orders, subscriptions, payments, refunds, workspaces }) => {
    const payload = billingCompensation.payload
    const hit = { hit: sql`1` }
    const queries = [
      subscriptions.length > 0 &&
        db
          .select(hit)
          .from(subscription)
          .where(
            and(
              eq(subscription.provider, 'stripe'),
              inArray(subscription.providerSubscriptionId, subscriptions),
            ),
          ),
      payments.length > 0 &&
        db
          .select(hit)
          .from(payment)
          .where(and(eq(payment.provider, 'stripe'), inArray(payment.providerPaymentId, payments))),
      orders.length > 0 &&
        db
          .select(hit)
          .from(purchase)
          .where(and(eq(purchase.provider, 'stripe'), inArray(purchase.providerOrderId, orders))),
      customers.length > 0 &&
        db
          .select(hit)
          .from(billingCustomer)
          .where(
            and(
              eq(billingCustomer.provider, 'stripe'),
              inArray(billingCustomer.providerCustomerId, customers),
            ),
          ),
      workspaces.length > 0 &&
        db.select(hit).from(organization).where(inArray(organization.id, workspaces)),
      refunds.length > 0 &&
        db
          .select(hit)
          .from(paymentRefund)
          .where(
            and(
              eq(paymentRefund.provider, 'stripe'),
              inArray(paymentRefund.providerRefundId, refunds),
            ),
          ),
      refunds.length > 0 &&
        db
          .select(hit)
          .from(refundRequest)
          .innerJoin(payment, eq(payment.id, refundRequest.paymentId))
          .where(
            and(eq(payment.provider, 'stripe'), inArray(refundRequest.providerRefundId, refunds)),
          ),
      // 竞争订阅回滚后，订阅和付款只留在补偿任务里
      subscriptions.length + payments.length + refunds.length > 0 &&
        db
          .select(hit)
          .from(billingCompensation)
          .where(
            and(
              sql`${payload}->>'provider' = 'stripe'`,
              or(
                inArray(sql`${payload}->>'providerSubscriptionId'`, subscriptions),
                inArray(sql`${payload}->'payment'->>'providerPaymentId'`, payments),
                inArray(billingCompensation.providerRefundId, refunds),
              ),
            ),
          ),
    ]
    for (const query of queries) if (query && (await query.limit(1)).length) return true
    return false
  }
}

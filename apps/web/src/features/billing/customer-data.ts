import type { PaymentProviderId } from '@saas/billing'
import {
  type CreditPageInput,
  getCreditBalance,
  getCreditBatches,
  getCreditLedger,
  getCreditSummary,
} from '@saas/credits'
import {
  type Database,
  payment,
  plan,
  planPrice,
  purchase,
  refundRequest,
  scoped,
  subscription,
  webhookEvent,
} from '@saas/db'
import { getEntitlements } from '@saas/entitlements'
import { and, asc, desc, eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import { creditSource, ledgerDetail } from './ledger-detail.ts'
import { billingSubscriptionSummary } from './summary.ts'

export const creditPageSchema = z.object({
  limit: z.number().int().min(1).max(100).default(25),
  cursor: z
    .object({
      createdAt: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/)
        .refine((value) => Number.isFinite(Date.parse(value))),
      id: z.uuid(),
    })
    .optional(),
})

export async function customerCatalog(
  db: Database,
  readiness: { id: string; available: boolean }[],
) {
  const plans = await db
    .select({
      id: plan.id,
      key: plan.key,
      name: plan.name,
      type: plan.type,
      credits: plan.credits,
      creditExpiryDays: plan.creditExpiryDays,
      features: plan.features,
    })
    .from(plan)
    .where(eq(plan.active, true))
    .orderBy(asc(plan.sort))
  const prices = await db
    .select({
      id: planPrice.id,
      planId: planPrice.planId,
      provider: planPrice.provider,
      amount: planPrice.amount,
      currency: planPrice.currency,
      interval: planPrice.interval,
      active: planPrice.active,
      synced: planPrice.providerPriceId,
    })
    .from(planPrice)
  return {
    plans,
    prices: prices.map(({ synced, ...price }) => ({
      ...price,
      available:
        price.active &&
        Boolean(synced) &&
        !synced.startsWith('unsynced:') &&
        price.currency.toUpperCase() === 'USD' &&
        readiness.some((p) => p.id === price.provider && p.available),
    })),
    providers: readiness,
  }
}

export async function customerBilling(
  db: Database,
  workspaceId: string,
  role: string,
  pastDueGraceDays: number,
) {
  const entitlements = await getEntitlements(db, workspaceId, { pastDueGraceDays })
  const credits =
    role === 'owner' || role === 'admin' ? await getCreditBalance(db, workspaceId) : null
  const scope = scoped(db, workspaceId)
  const subscriptionFields = {
    id: subscription.id,
    provider: subscription.provider,
    planPriceId: subscription.planPriceId,
    name: plan.name,
    plan: { key: plan.key, sort: plan.sort, features: plan.features },
    pastDueSince: subscription.pastDueSince,
    status: subscription.status,
    currentPeriodEnd: subscription.currentPeriodEnd,
    cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
  }
  const history = await scope
    .select(subscription, { fields: subscriptionFields })
    .innerJoin(plan, eq(subscription.planId, plan.id))
    .orderBy(desc(subscription.createdAt))
    .limit(50)
  const currentSubscriptions =
    role === 'owner' || role === 'admin'
      ? await scope
          .select(subscription, {
            fields: subscriptionFields,
            where: sql`(${subscription.status} in ('active', 'trialing', 'past_due')
              or ${subscription.currentPeriodEnd} > now())`,
          })
          .innerJoin(plan, eq(subscription.planId, plan.id))
          .orderBy(desc(subscription.createdAt))
      : []
  const summary =
    role === 'owner' || role === 'admin'
      ? {
          ...billingSubscriptionSummary(currentSubscriptions, { pastDueGraceDays }),
          credits: await getCreditSummary(db, workspaceId),
        }
      : null
  const subscriptions = history.map(({ plan: _plan, pastDueSince: _pastDueSince, ...sub }) => sub)
  if (role !== 'owner')
    return {
      entitlements,
      summary,
      credits,
      subscriptions,
      payments: [],
      refunds: [],
    }
  const [payments, refunds] = await Promise.all([
    scope
      .select(payment, {
        fields: {
          id: payment.id,
          provider: payment.provider,
          amount: payment.amount,
          currency: payment.currency,
          status: payment.status,
          refundedAmount: payment.refundedAmount,
          paidAt: payment.paidAt,
        },
      })
      .orderBy(desc(payment.paidAt))
      .limit(50),
    scope
      .select(refundRequest, {
        fields: {
          id: refundRequest.id,
          paymentId: refundRequest.paymentId,
          status: refundRequest.status,
          createdAt: refundRequest.createdAt,
        },
      })
      .orderBy(desc(refundRequest.createdAt))
      .limit(50),
  ])
  return { entitlements, summary, credits, subscriptions, payments, refunds }
}

export async function customerUsage(
  db: Database,
  workspaceId: string,
  userId: string,
  role: string,
  input: CreditPageInput,
  kind: 'ledger' | 'batches',
) {
  const manager = role === 'owner' || role === 'admin'
  const ledger = await getCreditLedger(db, workspaceId, {
    ...(kind === 'ledger' ? input : { limit: input.limit ?? 25 }),
    ...(manager ? {} : { userId }),
  })
  const safeLedger = {
    ...ledger,
    // 只返回页面需要的说明（ledger-detail.ts），不返回内部引用编号与批次编号
    items: ledger.items.map(({ id, type, delta, refType, createdAt }) => ({
      id,
      type,
      delta,
      detail: ledgerDetail(refType),
      createdAt,
    })),
  }
  const [balance, batches] = manager
    ? await Promise.all([
        getCreditBalance(db, workspaceId),
        getCreditBatches(
          db,
          workspaceId,
          kind === 'batches' ? input : { limit: input.limit ?? 25 },
        ),
      ])
    : [null, null]
  return {
    ledger: safeLedger,
    balance,
    batches: batches
      ? {
          ...batches,
          items: batches.items.map(({ source, amount, remaining, status, expiresAt }) => ({
            source: creditSource(source),
            amount,
            remaining,
            status,
            expiresAt,
          })),
        }
      : null,
  }
}

/**
 * 付款回跳页查「这一笔」是否已入账（退款后仍算到过账），只看本空间：
 * - 一次性付款：按平台订单或结账编号（Stripe 结账编号、PayPal 订单）查本空间的购买记录；
 * - 订阅：PayPal 回跳带订阅编号；Stripe 回跳只有结账编号，按一天内已处理的 checkout.session.completed 通知找到订阅编号。
 *   订阅在本空间名下且已有付款记录才算到账（建关联不发积分，首笔付款入账才发）。
 */
export async function checkoutReceived(
  db: Database,
  workspaceId: string,
  input: { provider: PaymentProviderId; providerRef?: string; subscriptionId?: string },
) {
  const scope = scoped(db, workspaceId)
  if (input.providerRef) {
    const [order] = await scope.select(purchase, {
      fields: { status: purchase.status },
      where: sql`${purchase.provider} = ${input.provider} and ${purchase.providerOrderId} = ${input.providerRef}`,
    })
    if (order) return order.status === 'paid' || order.status === 'refunded'
  }
  let providerSubscriptionId = input.subscriptionId
  if (!providerSubscriptionId && input.provider === 'stripe' && input.providerRef) {
    const [completed] = await db
      .select({
        subscription: sql<
          string | null
        >`${webhookEvent.payload}->'data'->'object'->>'subscription'`,
      })
      .from(webhookEvent)
      .where(
        and(
          eq(webhookEvent.provider, 'stripe'),
          eq(webhookEvent.type, 'checkout.session.completed'),
          eq(webhookEvent.status, 'processed'),
          sql`${webhookEvent.receivedAt} > now() - interval '1 day'`,
          sql`${webhookEvent.payload}->'data'->'object'->>'id' = ${input.providerRef}`,
        ),
      )
      .limit(1)
    providerSubscriptionId = completed?.subscription ?? undefined
  }
  if (!providerSubscriptionId) return false
  // 条件放进 scoped 的 where：再链 .where() 会覆盖空间过滤
  const [paid] = await scope
    .select(subscription, {
      fields: { id: payment.id },
      where: sql`${subscription.provider} = ${input.provider} and ${subscription.providerSubscriptionId} = ${providerSubscriptionId}`,
    })
    .innerJoin(payment, eq(payment.subscriptionId, subscription.id))
    .limit(1)
  return Boolean(paid)
}

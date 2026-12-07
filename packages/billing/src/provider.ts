import type {
  JsonValue,
  PaymentKind,
  PaymentProviderId,
  Plan,
  PlanPrice,
  SubscriptionStatus,
} from '@saas/db/schema'

/** Invalid delivery authentication; transport/enrichment failures remain retryable errors. */
export class WebhookVerificationError extends Error {}

const PUBLIC_ID = /^[A-Za-z0-9_-]{1,100}$/
const publicId = (value: string) => (PUBLIC_ID.test(value) ? value : '(unrecognized id)')

/**
 * 本地价格在支付平台上对应到多条候选价格，同步停下让人核对。
 * 消息只含经校验的对象编号（不合格式的编号换成占位），可以原样打印给执行人；
 * catalogItem 由目录同步补上（如「pro month 2000」）。
 */
export class CatalogMappingConflictError extends Error {
  readonly provider: string
  readonly planPriceId: string
  readonly container: string
  readonly candidates: readonly string[]
  catalogItem?: string
  constructor(input: {
    provider: string
    planPriceId: string
    container: string
    candidates: readonly string[]
  }) {
    super('Several provider prices match one local catalog price')
    this.name = 'CatalogMappingConflictError'
    this.provider = publicId(input.provider)
    this.planPriceId = publicId(input.planPriceId)
    this.container = publicId(input.container)
    this.candidates = input.candidates.map(publicId)
  }

  /** 给执行人的处理提示：目录项、对象编号与手动选定的操作 */
  instructions(): string[] {
    return [
      `Catalog item ${this.catalogItem ?? '(unknown)'} (local plan_price ${this.planPriceId}) matches ${this.candidates.length} ${this.provider} prices on ${this.container}: ${this.candidates.join(', ')}.`,
      `Check each price's current use in the ${this.provider} dashboard and choose one. Then set plan_price.provider_price_id to the chosen Price ID for local plan_price ${this.planPriceId}, archive the unused ones, and rerun the sync.`,
    ]
  }
}

/** 价格同步里调用支付平台的步骤，错误提示原样打印这些固定文本 */
export type CatalogSyncStep =
  | 'look up the mapped price'
  | 'find created prices by lookup key'
  | 'find created prices on the product'
  | 'look up the product'
  | 'create the product'
  | 'create the price'

/**
 * 价格同步在某一步调用支付平台失败：写清哪一步、哪个对象和平台的错误码。
 * 消息只含固定步骤名、经校验的编号与错误码（不含平台返回的说明文字和请求细节），可以原样打印；
 * 原错误留在 cause 里。catalogItem 由目录同步补上。
 */
export class CatalogSyncStepError extends Error {
  readonly provider: string
  readonly step: CatalogSyncStep
  readonly objectId: string
  readonly planPriceId: string
  readonly reason: string
  catalogItem?: string
  constructor(input: {
    provider: string
    step: CatalogSyncStep
    objectId: string
    planPriceId: string
    reason: string
    cause: unknown
  }) {
    const provider = publicId(input.provider)
    const objectId = publicId(input.objectId)
    const reason = publicId(input.reason)
    super(`${provider} request failed at step "${input.step}" for ${objectId} (${reason})`, {
      cause: input.cause,
    })
    this.name = 'CatalogSyncStepError'
    this.provider = provider
    this.step = input.step
    this.objectId = objectId
    this.planPriceId = publicId(input.planPriceId)
    this.reason = reason
  }

  instructions(): string[] {
    return [
      `Catalog item ${this.catalogItem ?? '(unknown)'} (local plan_price ${this.planPriceId}): ${this.message}.`,
    ]
  }
}

export type { PaymentProviderId } from '@saas/db/schema'

export interface ProviderCapabilities {
  portal: boolean
  changePlan: boolean
  refundsViaApi: boolean
  merchantOfRecord: boolean
}

/** Metadata is trusted only when establishing the initial local association. */
export interface CheckoutMetadata {
  workspaceId: string
  planPriceId: string
  userId: string
}

export interface CheckoutInput {
  workspaceId: string
  userId: string
  price: PlanPrice
  mode: 'subscription' | 'one_time'
  successUrl: string
  cancelUrl: string
  customerEmail: string
  providerCustomerId?: string
  idempotencyKey: string
}

export interface SubscriptionSnapshot {
  providerSubscriptionId: string
  providerCustomerId: string | null
  providerPriceId: string
  status: SubscriptionStatus
  /** Preserve the actual remote status for reconciliation (e.g. PayPal SUSPENDED). */
  remoteStatus: string
  /** Unpaid remote subscriptions may have no service period. */
  currentPeriodStart: Date | null
  currentPeriodEnd: Date | null
  cancelAtPeriodEnd: boolean
  canceledAt: Date | null
  trialEnd: Date | null
  pastDueSince: Date | null
  metadata: CheckoutMetadata | null
  raw: JsonValue
}

export interface OrderSnapshot {
  providerOrderId: string
  providerCustomerId: string | null
  providerPriceId: string | null
  status: 'pending' | 'paid' | 'refunded' | 'failed'
  amount: number
  currency: string
  metadata: CheckoutMetadata | null
  raw: JsonValue
}

/** Stripe PaymentIntent, PayPal Capture (one_time) or Sale (subscription). */
export interface PaymentReference {
  providerPaymentId: string
  kind: PaymentKind
}

export type PaymentAssociation =
  | { kind: 'one_time'; providerOrderId: string; providerSubscriptionId?: never }
  | {
      kind: 'initial' | 'renewal' | 'adjustment'
      providerSubscriptionId: string
      providerOrderId?: never
    }

export type PaymentSnapshot = (
  | (Extract<PaymentAssociation, { kind: 'one_time' }> & { period: null })
  | (Extract<PaymentAssociation, { kind: 'initial' | 'renewal' | 'adjustment' }> & {
      period: { start: Date; end: Date }
    })
) & {
  providerPaymentId: string
  /** Actual historical price, independent of the current mutable subscription. */
  providerPriceId?: string | null
  providerCustomerId: string | null
  amount: number
  currency: string
  paidAt: Date
  /** null means the provider does not expose a cumulative total; preserve local refunds. */
  refundedAmount: number | null
  status: 'succeeded' | 'refunded' | 'partially_refunded' | 'disputed'
  metadata: CheckoutMetadata | null
  raw: JsonValue
}

interface EventBase {
  provider: PaymentProviderId
  occurredAt: Date
  raw: JsonValue
}

/** Every delivery is deduplicated as a unit; its typed events are processed in one transaction. */
export type NormalizedEvent = EventBase &
  (
    | ({
        type: 'checkout.completed'
        providerCheckoutId: string
        providerCustomerId: string | null
        metadata: CheckoutMetadata
      } & (
        | { mode: 'subscription'; providerSubscriptionId: string; providerOrderId?: never }
        | { mode: 'one_time'; providerOrderId: string; providerSubscriptionId?: never }
      ))
    | {
        type: 'subscription.activated'
        subscription: SubscriptionSnapshot
      }
    | {
        type: 'subscription.updated'
        subscription: SubscriptionSnapshot
      }
    | {
        type: 'subscription.renewed'
        providerSubscriptionId: string
        providerPaymentId: string
        periodStart: Date
        periodEnd: Date
      }
    | {
        type: 'subscription.past_due'
        providerSubscriptionId: string
        pastDueSince: Date
        status: 'past_due' | 'paused'
      }
    | {
        type: 'subscription.canceled'
        providerSubscriptionId: string
        status: 'canceled' | 'expired'
        canceledAt: Date
        currentPeriodEnd: Date | null
      }
    | {
        type: 'payment.succeeded'
        payment: PaymentSnapshot
      }
    | {
        type: 'payment.refunded'
        providerPaymentId: string
        providerRefundId: string
        amount: number
        currency: string
        /** Cumulative refunded amount, not this refund's delta. */
        refundedAmount: number | null
      }
    | {
        type: 'payment.disputed'
        providerPaymentId: string
        providerDisputeId: string
        amount: number
        currency: string
      }
  )

export interface VerifiedWebhook {
  providerEventId: string
  /** Original remote event name, including deliveries with zero supported internal events. */
  type: string
  events: NormalizedEvent[]
}

export interface RefundInput extends PaymentReference {
  /** Stable request ID reused on retries and concurrent review attempts. */
  idempotencyKey: string
  /** Smallest currency unit; omitted means refund the remaining full amount. */
  amount?: number
  currency: string
}

export interface PlanSyncInput {
  plan: Pick<Plan, 'id' | 'key' | 'name' | 'type' | 'active'>
  price: Pick<PlanPrice, 'id' | 'interval' | 'amount' | 'currency' | 'active'>
  /** Existing mapping allows adapters to reuse immutable remote prices/plans. */
  providerPriceId?: string
  idempotencyKey: string
}

/** All platform access, including missing-association repair and reconciliation, stays here. */
export interface PaymentProvider {
  readonly id: PaymentProviderId
  readonly capabilities: ProviderCapabilities
  createCheckout(input: CheckoutInput): Promise<{ url: string; providerRef: string }>
  /** PayPal capture advances remote state; only verified payment events grant credits. */
  confirmCheckout?(providerRef: string, options: { idempotencyKey: string }): Promise<void>
  verifyWebhook(req: Request, rawBody: string): Promise<VerifiedWebhook>
  cancelSubscription(subId: string, opts: { atPeriodEnd: boolean }): Promise<void>
  resumeSubscription?(subId: string): Promise<void>
  changePlan?(subId: string, newPrice: PlanPrice, opts: { atPeriodEnd: boolean }): Promise<void>
  getPortalUrl?(customerId: string, returnUrl: string): Promise<string>
  refund?(input: RefundInput): Promise<{ providerRefundId: string }>
  getSubscription(subId: string): Promise<SubscriptionSnapshot>
  getOrder(orderId: string): Promise<OrderSnapshot>
  getPayment(payment: PaymentReference): Promise<PaymentSnapshot>
  /**
   * active：远端价格是否仍可售（Stripe 归档的价格为 false）；不提供时按可售处理。
   * 同步只在远端可售且套餐启用时启用本地价格。
   */
  syncPlan(input: PlanSyncInput): Promise<{ providerPriceId: string; active?: boolean }>
  /**
   * 调价时归档被替换的旧价格（只停用，不删除、不改编号；已有订阅照旧按旧价续费）。
   * 先读远端状态，已归档就跳过；幂等键由调用方按「旧价:新价:本次运行」生成。
   * 不提供时由同步在本地切换提交后打印操作提示，请人在支付平台后台手动停用。
   */
  archivePrice?(input: { providerPriceId: string; idempotencyKey: string }): Promise<void>
}

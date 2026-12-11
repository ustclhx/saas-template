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

/**
 * 只把格式确定的价格编号原样打印：Stripe Price ID（price_ 开头）、PayPal 计划（P- 开头）与本地占位
 * （unsynced:<提供方>:<编号>）；其他内容（误填的连接串、带引号的文本等）一律不回显，打印固定标记。
 * 演练输出与写入时的提示共用这条规则，控制台遮挡只作为第二道防线。
 */
export const UNRECOGNIZED_PRICE_ID = '[unrecognized price id]'

export function shownMapping(mapping: string): string {
  return /^price_[A-Za-z0-9_]{1,255}$/.test(mapping) ||
    /^P-[A-Z0-9]{1,64}$/.test(mapping) ||
    /^unsynced:[a-z]+:[A-Za-z0-9-]{1,64}$/.test(mapping)
    ? mapping
    : UNRECOGNIZED_PRICE_ID
}

/** 价格同步里调用支付平台的步骤，错误提示原样打印这些固定文本 */
export type CatalogSyncStep =
  | 'look up the mapped price'
  | 'find created prices by lookup key'
  | 'find created prices on the product'
  | 'look up the product'
  | 'create the product'
  | 'create the price'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** 各字段按自己的确定格式校验，不合格式的一律换成固定标记，不回显 */
const shownProduct = (id: string) =>
  /^saas_plan_[0-9a-f]{32}$/.test(id) ? id : '[unrecognized product id]'
const shownLookupKey = (key: string) =>
  /^saas_plan_price_[0-9a-f-]{36}$/.test(key) ? key : '[unrecognized lookup key]'
const shownPlanPrice = (id: string) => (UUID.test(id) ? id : '[unrecognized plan_price id]')
/** 错误码由适配器先按认可的公开代码筛过；这里再按格式兜底 */
const shownReason = (reason: string) =>
  /^[a-z][a-z0-9_]{0,63}$/.test(reason) ? reason : 'unrecognized_error'

/**
 * 价格同步在某一步调用支付平台失败：写清哪一步、哪个商品或价格和平台的错误码。
 * 每个编号按字段的确定格式校验（价格沿用 shownMapping），不打印平台返回的说明文字和请求细节，
 * 消息可以原样打印；原错误留在 cause 里，命令行入口不打印它。catalogItem 由目录同步补上。
 */
export class CatalogSyncStepError extends Error {
  readonly provider: string
  readonly step: CatalogSyncStep
  readonly planPriceId: string
  readonly product?: string
  readonly price?: string
  readonly lookupKey?: string
  readonly reason: string
  catalogItem?: string
  constructor(input: {
    provider: 'stripe'
    step: CatalogSyncStep
    planPriceId: string
    product?: string
    price?: string
    lookupKey?: string
    reason: string
    cause: unknown
  }) {
    const price = input.price === undefined ? undefined : shownMapping(input.price)
    const lookupKey = input.lookupKey === undefined ? undefined : shownLookupKey(input.lookupKey)
    const product = input.product === undefined ? undefined : shownProduct(input.product)
    const reason = shownReason(input.reason)
    const objects = [
      price && `price ${price}`,
      lookupKey && `lookup key ${lookupKey}`,
      product && `product ${product}`,
    ]
      .filter(Boolean)
      .join(' on ')
    super(`${input.provider} request failed at step "${input.step}" for ${objects} (${reason})`, {
      cause: input.cause,
    })
    this.name = 'CatalogSyncStepError'
    this.provider = input.provider
    this.step = input.step
    this.planPriceId = shownPlanPrice(input.planPriceId)
    if (price !== undefined) this.price = price
    if (lookupKey !== undefined) this.lookupKey = lookupKey
    if (product !== undefined) this.product = product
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
        currentPeriodStart: Date | null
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
  /** 通知明确标着别的项目、且本站没有对应记录时的对方标记；不登记也不处理 */
  foreignApp?: string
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

/** 中止信号要传到真正的网络请求：中止后不再发出任何请求。不传时行为与重试策略不变。 */
export interface ProviderCallOptions {
  signal?: AbortSignal
}

/** All platform access, including missing-association repair and reconciliation, stays here. */
export interface PaymentProvider {
  readonly id: PaymentProviderId
  readonly capabilities: ProviderCapabilities
  createCheckout(input: CheckoutInput): Promise<{ url: string; providerRef: string }>
  /**
   * 结账前为空间建好平台客户并返回编号（Stripe）。同一空间重复或并发调用得到同一客户（幂等键按空间）；
   * 调用方在空间计费锁内把它记到 billing_customer，已记过的以库里为准。PayPal 没有空间级客户，不实现。
   */
  ensureCustomer?(input: { workspaceId: string; email: string }): Promise<string>
  /** PayPal capture advances remote state; only verified payment events grant credits. */
  confirmCheckout?(providerRef: string, options: { idempotencyKey: string }): Promise<void>
  verifyWebhook(req: Request, rawBody: string): Promise<VerifiedWebhook>
  cancelSubscription(
    subId: string,
    opts: { atPeriodEnd: boolean } & ProviderCallOptions,
  ): Promise<void>
  resumeSubscription?(subId: string): Promise<void>
  changePlan?(subId: string, newPrice: PlanPrice, opts: { atPeriodEnd: boolean }): Promise<void>
  getPortalUrl?(customerId: string, returnUrl: string): Promise<string>
  refund?(input: RefundInput): Promise<{ providerRefundId: string }>
  getSubscription(subId: string, opts?: ProviderCallOptions): Promise<SubscriptionSnapshot>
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

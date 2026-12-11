import type { PlanPrice } from '@saas/db/schema'
import Stripe from 'stripe'
import {
  CatalogMappingConflictError,
  type CatalogSyncStep,
  CatalogSyncStepError,
  type CheckoutInput,
  type PaymentProvider,
  type PlanSyncInput,
  type RefundInput,
} from '../provider.ts'
import type { StripeClients } from './client.ts'
import { parseStripeMetadata } from './metadata.ts'
import { stripeCancelsAtPeriodEnd } from './snapshots.ts'

export type StripeOperations = Required<
  Pick<
    PaymentProvider,
    | 'createCheckout'
    | 'ensureCustomer'
    | 'getPortalUrl'
    | 'cancelSubscription'
    | 'resumeSubscription'
    | 'changePlan'
    | 'refund'
    | 'syncPlan'
    | 'archivePrice'
  >
>

function priceId(price: PlanPrice): string {
  if (price.provider !== 'stripe' || !price.active || !price.providerPriceId.startsWith('price_')) {
    throw new Error('Expected an active Stripe price mapping')
  }
  return price.providerPriceId
}

function requestOptions(key: string, prefix = ''): Stripe.RequestOptions {
  const idempotencyKey = `${prefix}${key}`
  if (!key.trim() || idempotencyKey.length > 255) {
    throw new Error('A nonempty stable idempotency key of at most 255 characters is required')
  }
  return { idempotencyKey }
}

export async function createStripeCheckout(
  stripe: Stripe,
  input: CheckoutInput,
  appId?: string | null,
) {
  // 新旧创建参数使用不同键，避免发布或回滚时因同键异参被 Stripe 拒绝。
  // v4：成功回跳地址加了结账编号占位（v3 起总带空间客户），参数变了，键也随之换版本；发布与回滚各用自己版本的键
  const options = requestOptions(input.idempotencyKey, 'v4:')
  const association = parseStripeMetadata({
    workspaceId: input.workspaceId,
    planPriceId: input.price.id,
    userId: input.userId,
  })
  if (!association) throw new Error('Checkout source metadata must contain UUIDs')
  const metadata = { ...association, ...(appId ? { app: appId } : {}) }
  if ((input.mode === 'subscription') !== (input.price.interval !== null)) {
    throw new Error('Checkout mode must match the price interval')
  }
  const session = await stripe.checkout.sessions.create(
    {
      mode: input.mode === 'one_time' ? 'payment' : 'subscription',
      // 模板不由 Stripe 代销，避免账户默认的 Managed Payments 改变结算模式。
      managed_payments: { enabled: false },
      // 平台价格只有 USD：关闭 Adaptive Pricing，避免 Stripe 按买家所在地换算成其他币种扣款。
      adaptive_pricing: { enabled: false },
      line_items: [{ price: priceId(input.price), quantity: 1 }],
      success_url: input.successUrl,
      cancel_url: input.cancelUrl,
      ...(input.providerCustomerId
        ? { customer: input.providerCustomerId }
        : {
            customer_email: input.customerEmail,
            ...(input.mode === 'one_time' ? { customer_creation: 'always' as const } : {}),
          }),
      metadata,
      ...(input.mode === 'subscription'
        ? { subscription_data: { metadata } }
        : { payment_intent_data: { metadata } }),
    },
    options,
  )
  if (!session.url) throw new Error('Stripe hosted Checkout session has no URL')
  return { url: session.url, providerRef: session.id }
}

/**
 * 结账前为空间建 Stripe 客户：幂等键只含空间编号，请求体只放按空间不变的元数据，
 * 入账前连续或并发结账（包括同一空间的不同所有者）都得到同一个客户
 * （Stripe 对同键并发请求回 409，SDK 自动重试；同键异参会被拒，所以邮箱不放进创建请求）。
 * 没有这一步时，每次结账都由 Stripe 新建客户，第二笔付款带着另一个客户入账，和空间已记下的客户对不上。
 * 邮箱随后单独写到客户上（结账页预填、收据），并发时以后写的为准。
 */
export async function createStripeCustomer(
  stripe: Stripe,
  input: { workspaceId: string; email: string },
  appId?: string | null,
): Promise<string> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.workspaceId))
    throw new Error('Stripe customer workspace must be a UUID')
  const created = await stripe.customers.create(
    { metadata: { workspaceId: input.workspaceId, ...(appId ? { app: appId } : {}) } },
    requestOptions(`saas:customer:${input.workspaceId}`),
  )
  if (created.email !== input.email)
    await stripe.customers.update(created.id, { email: input.email })
  return created.id
}

function objectId(object: string | { id: string }): string {
  return typeof object === 'string' ? object : object.id
}

async function releaseSchedule(stripe: Stripe, subscription: Stripe.Subscription) {
  if (subscription.schedule) {
    // Cancellation and an immediate change supersede a pending downgrade.
    await stripe.subscriptionSchedules.release(objectId(subscription.schedule))
  }
}

type Phase = Stripe.SubscriptionScheduleUpdateParams.Phase

function phaseDiscount(discount: Stripe.SubscriptionSchedule.Phase.Discount) {
  if (discount.discount) return { discount: objectId(discount.discount) }
  if (discount.promotion_code) return { promotion_code: objectId(discount.promotion_code) }
  if (discount.coupon) return { coupon: objectId(discount.coupon) }
  throw new Error('Stripe schedule discount has no reference')
}

/** Stripe unsets omitted phase settings on update; explicitly preserve existing billing terms. */
function phaseSettings(phase: Stripe.SubscriptionSchedule.Phase): Omit<Phase, 'items'> {
  const invoice = phase.invoice_settings
  return {
    ...(phase.application_fee_percent === null
      ? {}
      : { application_fee_percent: phase.application_fee_percent }),
    ...(phase.automatic_tax
      ? {
          automatic_tax: {
            enabled: phase.automatic_tax.enabled,
            ...(phase.automatic_tax.liability
              ? {
                  liability: {
                    type: phase.automatic_tax.liability.type,
                    ...(phase.automatic_tax.liability.account
                      ? { account: objectId(phase.automatic_tax.liability.account) }
                      : {}),
                  },
                }
              : {}),
          },
        }
      : {}),
    ...(phase.billing_cycle_anchor ? { billing_cycle_anchor: phase.billing_cycle_anchor } : {}),
    ...(phase.billing_thresholds
      ? {
          billing_thresholds: {
            ...(phase.billing_thresholds.amount_gte === null
              ? {}
              : { amount_gte: phase.billing_thresholds.amount_gte }),
            ...(phase.billing_thresholds.reset_billing_cycle_anchor === null
              ? {}
              : {
                  reset_billing_cycle_anchor: phase.billing_thresholds.reset_billing_cycle_anchor,
                }),
          },
        }
      : {}),
    ...(phase.collection_method ? { collection_method: phase.collection_method } : {}),
    currency: phase.currency,
    ...(phase.default_payment_method
      ? { default_payment_method: objectId(phase.default_payment_method) }
      : {}),
    default_tax_rates: phase.default_tax_rates?.map((rate) => rate.id) ?? [],
    ...(phase.description ? { description: phase.description } : {}),
    discounts: phase.discounts.map(phaseDiscount),
    ...(invoice
      ? {
          invoice_settings: {
            ...(invoice.account_tax_ids
              ? { account_tax_ids: invoice.account_tax_ids.map(objectId) }
              : {}),
            ...(invoice.custom_fields ? { custom_fields: invoice.custom_fields } : {}),
            ...(invoice.days_until_due === null ? {} : { days_until_due: invoice.days_until_due }),
            ...(invoice.description ? { description: invoice.description } : {}),
            ...(invoice.footer ? { footer: invoice.footer } : {}),
            ...(invoice.issuer
              ? {
                  issuer: {
                    type: invoice.issuer.type,
                    ...(invoice.issuer.account
                      ? { account: objectId(invoice.issuer.account) }
                      : {}),
                  },
                }
              : {}),
          },
        }
      : {}),
    ...(phase.on_behalf_of ? { on_behalf_of: objectId(phase.on_behalf_of) } : {}),
    ...(phase.transfer_data
      ? {
          transfer_data: {
            destination: objectId(phase.transfer_data.destination),
            ...(phase.transfer_data.amount_percent === null
              ? {}
              : { amount_percent: phase.transfer_data.amount_percent }),
          },
        }
      : {}),
  }
}

export async function cancelStripeSubscription(
  stripe: Stripe,
  subId: string,
  opts: { atPeriodEnd: boolean },
): Promise<void> {
  const subscription = await stripe.subscriptions.retrieve(subId)
  await releaseSchedule(stripe, subscription)
  if (opts.atPeriodEnd) await stripe.subscriptions.update(subId, { cancel_at_period_end: true })
  else await stripe.subscriptions.cancel(subId, { invoice_now: false, prorate: false })
}

/**
 * Restore a period-end cancellation; an already canceled subscription cannot be restored.
 * Customer Portal 以 cancel_at 表达周期末取消，cancel_at_period_end=false 无法清除它，
 * 需按 Stripe 约定传空字符串清空 cancel_at；API 形态仍只撤销 cancel_at_period_end。
 */
export async function resumeStripeSubscription(stripe: Stripe, subId: string): Promise<void> {
  const subscription = await stripe.subscriptions.retrieve(subId)
  const item = subscription.items.data[0]
  const portalStyle =
    !subscription.cancel_at_period_end &&
    item !== undefined &&
    stripeCancelsAtPeriodEnd(subscription, item.current_period_end)
  await stripe.subscriptions.update(
    subId,
    portalStyle ? { cancel_at: '' } : { cancel_at_period_end: false },
  )
}

export async function changeStripePlan(
  stripe: Stripe,
  subId: string,
  newPrice: PlanPrice,
  opts: { atPeriodEnd: boolean },
): Promise<void> {
  const target = priceId(newPrice)
  if (!newPrice.interval) throw new Error('Subscription changes require a recurring price')
  const subscription = await stripe.subscriptions.retrieve(subId)
  const item = subscription.items.data[0]
  if (!item || subscription.items.has_more || subscription.items.data.length !== 1) {
    throw new Error('Plan changes require a single subscription item')
  }
  if (subscription.pending_update) throw new Error('Subscription has a pending payment update')
  if (stripeCancelsAtPeriodEnd(subscription, item.current_period_end))
    throw new Error('Resume the subscription before changing plan')
  const metadata = { ...subscription.metadata, planPriceId: newPrice.id }
  const intervalChange = item.price.recurring?.interval !== newPrice.interval
  if (!opts.atPeriodEnd) {
    await releaseSchedule(stripe, subscription)
    await stripe.subscriptions.update(subId, {
      items: [{ id: item.id, price: target, quantity: item.quantity ?? 1 }],
      metadata,
      proration_behavior: 'always_invoice',
      payment_behavior: 'error_if_incomplete',
    })
    // Credit grants are exclusively the verified payment-event consumer's responsibility.
    return
  }
  const schedule = subscription.schedule
    ? await stripe.subscriptionSchedules.retrieve(objectId(subscription.schedule))
    : // SDK request keys cover network retries. A later cancel/resume/downgrade must
      // create a fresh schedule rather than replaying a previously released one.
      await stripe.subscriptionSchedules.create({ from_subscription: subId })
  if (schedule.phases.length > 1 && schedule.metadata?.saasManaged !== 'plan_change') {
    throw new Error('Cannot replace an externally managed subscription schedule')
  }
  const current = schedule.phases.find(
    (phase) => phase.start_date === schedule.current_phase?.start_date,
  )
  if (!current) throw new Error('Stripe schedule has no current phase')
  const common = phaseSettings(current)
  const phaseItem = current.items[0]
  if (!phaseItem || current.items.length !== 1) throw new Error('Schedule must have a single item')
  const itemSettings = {
    quantity: item.quantity ?? 1,
    metadata: { ...phaseItem.metadata },
    discounts: phaseItem.discounts.map(phaseDiscount),
    tax_rates: phaseItem.tax_rates?.map((rate) => rate.id) ?? [],
    ...(phaseItem.billing_thresholds?.usage_gte == null
      ? {}
      : {
          billing_thresholds: { usage_gte: phaseItem.billing_thresholds.usage_gte },
        }),
  }
  await stripe.subscriptionSchedules.update(schedule.id, {
    end_behavior: 'release',
    metadata: { saasManaged: 'plan_change' },
    proration_behavior: 'none',
    phases: [
      {
        ...common,
        start_date: current.start_date,
        end_date: item.current_period_end,
        items: [{ ...itemSettings, price: item.price.id }],
        add_invoice_items: current.add_invoice_items.map((invoiceItem) => ({
          price: objectId(invoiceItem.price),
          ...(invoiceItem.quantity === null ? {} : { quantity: invoiceItem.quantity }),
          ...(invoiceItem.discountable === null ? {} : { discountable: invoiceItem.discountable }),
          discounts: invoiceItem.discounts.map(phaseDiscount),
          metadata: { ...invoiceItem.metadata },
          period: invoiceItem.period,
          tax_rates: invoiceItem.tax_rates?.map((rate) => rate.id) ?? [],
        })),
        metadata: { ...subscription.metadata },
        proration_behavior: 'none',
        ...(current.trial_end ? { trial_end: current.trial_end } : {}),
        ...(current.trial ? { trial: true } : {}),
      },
      {
        ...common,
        start_date: item.current_period_end,
        duration: { interval: newPrice.interval, interval_count: 1 },
        items: [{ ...itemSettings, price: target }],
        metadata,
        proration_behavior: 'none',
        // 月付↔年付：默认锚点在不按比例结算时沿用原锚点、把当前周期直接延长为新周期且不开票；
        // 从新阶段起点重置锚点，周期末才会按新价格开出整周期发票（同周期降级保持原锚点）。
        ...(intervalChange ? { billing_cycle_anchor: 'phase_start' as const } : {}),
      },
    ],
  })
}

export async function refundStripePayment(stripe: Stripe, input: RefundInput) {
  const options = requestOptions(input.idempotencyKey)
  if (input.amount !== undefined && (!Number.isSafeInteger(input.amount) || input.amount <= 0)) {
    throw new Error('Refund amount must be a positive integer in the smallest currency unit')
  }
  const refund = await stripe.refunds.create(
    {
      payment_intent: input.providerPaymentId,
      ...(input.amount === undefined ? {} : { amount: input.amount }),
    },
    options,
  )
  return { providerRefundId: refund.id }
}

/** 每个本地价格在 Stripe 上的长期查找键：幂等记录过期后重跑也能按它找回已建的价格 */
export const stripeLookupKey = (planPriceId: string) => `saas_plan_price_${planPriceId}`

/** 远端价格与本地价格逐项一致：商品、金额、币种、周期与本地标识 */
function assertSamePrice(existing: Stripe.Price, input: PlanSyncInput, productId?: string) {
  const product = typeof existing.product === 'string' ? existing.product : existing.product?.id
  if (
    (productId !== undefined && product !== productId) ||
    existing.unit_amount !== input.price.amount ||
    existing.currency !== input.price.currency.toLowerCase() ||
    (existing.recurring?.interval ?? null) !== input.price.interval ||
    (existing.recurring?.interval_count ?? 1) !== 1 ||
    existing.metadata.planId !== input.plan.id ||
    existing.metadata.planPriceId !== input.price.id
  ) {
    throw new Error('Immutable Stripe price mapping does not match the local price')
  }
}

/**
 * 在售与已归档的价格都要查（Stripe 的价格列表按 active 过滤，两种状态分别查），逐页查完；
 * 收集到两条匹配就停，交给调用方判定冲突。firstPageMissing 只在还没发出任何其他请求的第一页报错时询问：
 * 返回 true 表示要查的容器（商品）确实不存在、按没有匹配处理；翻页开始后的任何报错照常抛出。
 */
async function matchingPrices(
  stripe: Stripe,
  params: Stripe.PriceListParams,
  match: (price: Stripe.Price) => boolean,
  firstPageMissing?: (error: unknown) => Promise<boolean>,
): Promise<Stripe.Price[]> {
  const found: Stripe.Price[] = []
  let first = true
  for (const active of [true, false]) {
    let startingAfter: string | undefined
    for (;;) {
      const request = {
        ...params,
        active,
        limit: 100,
        ...(startingAfter ? { starting_after: startingAfter } : {}),
      }
      const page = await stripe.prices.list(request).catch(async (error: unknown) => {
        if (first && firstPageMissing && (await firstPageMissing(error))) return null
        throw error
      })
      if (!page) return []
      first = false
      for (const price of page.data) {
        if (!match(price)) continue
        found.push(price)
        if (found.length > 1) return found
      }
      const last = page.data.at(-1)
      if (!page.has_more || !last) break
      startingAfter = last.id
    }
  }
  return found
}

const isResourceMissing = (error: unknown): error is Stripe.errors.StripeInvalidRequestError =>
  error instanceof Stripe.errors.StripeInvalidRequestError && error.code === 'resource_missing'

/**
 * 认可原样打印的 Stripe 公开错误码（https://docs.stripe.com/error-codes，2026-12-07 核对）：
 * 只收价格同步与读账户可能遇到的。其他代码或没有代码时打印 SDK 的固定错误类型。
 */
const STRIPE_PUBLIC_CODES = new Set([
  'resource_missing',
  'resource_already_exists',
  'secret_key_required',
  'api_key_expired',
  'livemode_mismatch',
  'parameter_invalid_empty',
  'parameter_invalid_integer',
  'parameter_invalid_string_blank',
  'parameter_invalid_string_empty',
  'parameter_missing',
  'parameter_unknown',
  'parameters_exclusive',
  'idempotency_key_in_use',
  'lock_timeout',
  'rate_limit',
  'account_invalid',
])
const STRIPE_ERROR_TYPES: Record<string, string> = {
  StripeInvalidRequestError: 'invalid_request_error',
  StripeAuthenticationError: 'authentication_error',
  StripePermissionError: 'permission_error',
  StripeRateLimitError: 'rate_limit_error',
  StripeAPIError: 'api_error',
  StripeConnectionError: 'connection_error',
  StripeIdempotencyError: 'idempotency_error',
}

/** Stripe 报错的安全错误码：认可的公开代码或固定错误类型；不是 Stripe 报错时返回 null */
export function stripeErrorCode(error: unknown): string | null {
  if (!(error instanceof Stripe.errors.StripeError)) return null
  if (error.code && STRIPE_PUBLIC_CODES.has(error.code)) return error.code
  return STRIPE_ERROR_TYPES[error.type] ?? 'stripe_error'
}

/** 价格同步里的一次 Stripe 请求：Stripe 报错时换成写清步骤、对象和错误码的错误；本地核对的错误原样抛出 */
async function syncStep<T>(
  step: CatalogSyncStep,
  objects: { product?: string; price?: string; lookupKey?: string },
  input: PlanSyncInput,
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run()
  } catch (error) {
    const reason = stripeErrorCode(error)
    if (reason === null) throw error
    throw new CatalogSyncStepError({
      provider: 'stripe',
      step,
      planPriceId: input.price.id,
      ...objects,
      reason,
      cause: error,
    })
  }
}

/**
 * 本地还是占位时找回远端已建的价格（Stripe 已建好、本地回写没提交，且幂等记录可能已过期）：
 * 先按查找键找；没有查找键的旧价格按确定的商品和本地标识元数据找。在售与已归档都算，
 * 找到已归档的保留原编号（调用方据 active=false 让本地保持停用）；多个候选时停下让人核对。
 */
async function findCreatedPrice(stripe: Stripe, input: PlanSyncInput, productId: string) {
  const conflict = (candidates: Stripe.Price[]) =>
    new CatalogMappingConflictError({
      provider: 'stripe',
      planPriceId: input.price.id,
      container: productId,
      candidates: candidates.map((price) => price.id),
    })
  const lookupKey = stripeLookupKey(input.price.id)
  const keyed = await syncStep(
    'find created prices by lookup key',
    { lookupKey, product: productId },
    input,
    () => matchingPrices(stripe, { lookup_keys: [lookupKey] }, () => true),
  )
  if (keyed.length > 1) throw conflict(keyed)
  const candidates = keyed.length
    ? keyed
    : await syncStep('find created prices on the product', { product: productId }, input, () =>
        matchingPrices(
          stripe,
          { product: productId },
          (price) =>
            price.metadata.planPriceId === input.price.id &&
            price.metadata.planId === input.plan.id,
          // 首次建价时商品还不存在，Stripe 按不存在的商品查价格直接报 resource_missing：
          // 只在第一页、Stripe 指明缺的是 product 时视为没有已建价格；没指明字段时单独查商品也确认不存在才算，指明别的字段照常失败
          async (error) => {
            if (!isResourceMissing(error)) return false
            if (error.param === 'product') return true
            // 指明的是别的字段：不是商品不存在，照常失败
            if (error.param) return false
            return stripe.products.retrieve(productId).then(
              () => false,
              (retrieveError: unknown) => {
                if (isResourceMissing(retrieveError)) return true
                throw retrieveError
              },
            )
          },
        ),
      )
  if (candidates.length > 1) throw conflict(candidates)
  const [candidate] = candidates
  if (candidate) assertSamePrice(candidate, input, productId)
  return candidate ?? null
}

/**
 * 订阅商品的卡账单描述（完整描述，5–22 个字符，不能含 `<>\\'"*`）：账户缩短前缀加站名后缀，
 * 如「LUCINUM GANJIDAY」。只用于之后新建的订阅商品，已有商品不改。
 */
export function subscriptionStatementDescriptor(prefix: string, suffix: string): string {
  const descriptor = `${prefix.trim()} ${suffix}`
  if (descriptor.length < 5 || descriptor.length > 22 || /[<>\\'"*]/.test(descriptor))
    throw new Error(
      `Stripe statement descriptor "${descriptor}" must be 5–22 characters without <>\\'"*; shorten billing.statementSuffix`,
    )
  return descriptor
}

/**
 * 账户的有效缩短前缀：显式设了 statement_descriptor_prefix 就用它；没设时 Stripe 取静态描述的前 10 个字符
 * （https://docs.stripe.com/get-started/account/statement-descriptors#set-the-static-statement-descriptor-or-prefix）。
 */
export function effectiveStatementPrefix(settings: {
  prefix?: string | null
  descriptor?: string | null
}): string | null {
  const explicit = settings.prefix?.trim()
  if (explicit) return explicit
  const shortened = settings.descriptor?.slice(0, 10).trim()
  return shortened || null
}

/** 读 Stripe 账户的有效缩短前缀（只读请求）；正式价格同步写入前也用它核对演练时给的前缀 */
export async function readStripeStatementPrefix(stripe: Stripe): Promise<string | null> {
  const account = await stripe.accounts.retrieveCurrent()
  return effectiveStatementPrefix({
    prefix: account.settings?.card_payments?.statement_descriptor_prefix ?? null,
    descriptor: account.settings?.payments?.statement_descriptor ?? null,
  })
}

async function accountStatementPrefix(stripe: Stripe): Promise<string> {
  const prefix = await readStripeStatementPrefix(stripe)
  if (!prefix)
    throw new Error(
      'Stripe account has no statement descriptor or shortened prefix; set them in the Stripe Dashboard, or set billing.statementSuffix to null',
    )
  return prefix
}

export async function syncStripePlan(
  stripe: Stripe,
  input: PlanSyncInput,
  statementSuffix?: string | null,
  /** 已确认的账户缩短前缀：正式同步在写入前核对过一次，整次执行用它生成所有描述，不再读账户 */
  statementPrefix?: string | null,
) {
  const options = requestOptions(input.idempotencyKey)
  if ((input.plan.type === 'subscription') !== (input.price.interval !== null)) {
    throw new Error('Plan type must match the price interval')
  }
  const productId = `saas_plan_${input.plan.id.replaceAll('-', '')}`
  if (input.providerPriceId) {
    const mapped = input.providerPriceId
    const existing = await syncStep('look up the mapped price', { price: mapped }, input, () =>
      stripe.prices.retrieve(mapped),
    )
    assertSamePrice(existing, input)
    return { providerPriceId: existing.id, active: existing.active }
  }
  const created = await findCreatedPrice(stripe, input, productId)
  if (created) return { providerPriceId: created.id, active: created.active }
  const productExists = await syncStep('look up the product', { product: productId }, input, () =>
    stripe.products.retrieve(productId).then(
      () => true,
      (error: unknown) => {
        if (isResourceMissing(error)) return false
        throw error
      },
    ),
  )
  if (!productExists) {
    await syncStep('create the product', { product: productId }, input, async () =>
      stripe.products.create(
        {
          id: productId,
          name: input.plan.name,
          metadata: { planId: input.plan.id },
          // 卡账单站名：之后新建的订阅商品带「账户缩短前缀 后缀」；已有商品不改，积分包不带
          ...(input.plan.type === 'subscription' && statementSuffix
            ? {
                statement_descriptor: subscriptionStatementDescriptor(
                  statementPrefix ?? (await accountStatementPrefix(stripe)),
                  statementSuffix,
                ),
              }
            : {}),
        },
        { idempotencyKey: `saas:product:${input.plan.id}` },
      ),
    )
  }
  const price = await syncStep('create the price', { product: productId }, input, () =>
    stripe.prices.create(
      {
        product: productId,
        currency: input.price.currency.toLowerCase(),
        unit_amount: input.price.amount,
        active: input.plan.active && input.price.active,
        // 查找键唯一：并发重跑时第二条创建被 Stripe 拒绝，不会多建
        lookup_key: stripeLookupKey(input.price.id),
        ...(input.price.interval ? { recurring: { interval: input.price.interval } } : {}),
        metadata: { planId: input.plan.id, planPriceId: input.price.id },
      },
      options,
    ),
  )
  return { providerPriceId: price.id, active: price.active }
}

/**
 * 调价后归档被替换的旧价格：只停用（active=false），保留编号，已有订阅不受影响。
 * 先读远端真实状态，已归档就不再写（回滚后再次调价、上次请求被缓存成失败时都按实际状态处理）。
 */
async function archiveStripePrice(
  stripe: Stripe,
  input: { providerPriceId: string; idempotencyKey: string },
) {
  if (!/^price_[A-Za-z0-9_]+$/.test(input.providerPriceId))
    throw new Error('Expected a Stripe Price ID to archive')
  const current = await stripe.prices.retrieve(input.providerPriceId)
  if (!current.active) return
  await stripe.prices.update(
    input.providerPriceId,
    { active: false },
    requestOptions(input.idempotencyKey),
  )
}

/** Compose these operations with retrieval and verification in the next adapter slice. */
/** statementSuffix / statementPrefix 只用于价格同步新建的订阅商品描述，结账不用 */
export function createStripeOperations(
  stripe: Stripe,
  appId?: string | null,
  statementSuffix?: string | null,
  statementPrefix?: string | null,
  clientFor: StripeClients = () => stripe,
): StripeOperations {
  return {
    createCheckout: (input) => createStripeCheckout(stripe, input, appId),
    ensureCustomer: (input) => createStripeCustomer(stripe, input, appId),
    getPortalUrl: async (customerId, returnUrl) =>
      (await stripe.billingPortal.sessions.create({ customer: customerId, return_url: returnUrl }))
        .url,
    cancelSubscription: (subId, opts) =>
      cancelStripeSubscription(clientFor(opts.signal), subId, opts),
    resumeSubscription: (subId) => resumeStripeSubscription(stripe, subId),
    changePlan: (subId, newPrice, opts) => changeStripePlan(stripe, subId, newPrice, opts),
    refund: (input) => refundStripePayment(stripe, input),
    syncPlan: (input) => syncStripePlan(stripe, input, statementSuffix, statementPrefix),
    archivePrice: (input) => archiveStripePrice(stripe, input),
  }
}

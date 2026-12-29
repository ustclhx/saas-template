import type { PlanFeatures } from '@saas/db'
import type { customerCatalog } from '../billing/customer-data.ts'
import type { ProjectPricingData } from './pricing-catalog.project.ts'

export type BillingInterval = 'month' | 'year'

/**
 * 定价区块展示的套餐，字段对应 `plan` 与 `plan_price`（金额为最小货币单位）。
 * 首页首屏使用构建快照，定价页优先使用缓存目录；结账仍由服务端读取实时价格。
 */
export interface PricingPlan {
  readonly key: string
  readonly name: string
  readonly type: 'subscription' | 'credit_pack'
  readonly credits: number
  readonly creditExpiryDays: number | null
  readonly features: PlanFeatures
  readonly maxSeats: number | null
  readonly storageGb: number | null
  readonly highlighted?: boolean
  readonly prices: readonly {
    readonly interval: BillingInterval | null
    readonly amount: number
    readonly currency: string
  }[]
}

export type PricingCatalog = Omit<Awaited<ReturnType<typeof customerCatalog>>, 'providers'> & {
  /** 项目附加的服务端数据（pricing-catalog.project.ts），只在服务端缓存与快照里，不下发浏览器 */
  readonly project?: ProjectPricingData
}
/** 已打开的页面维持原有刷新频率，避免随服务端内存缓存一起缩短轮询间隔。 */
export const PRICING_POLL_MS = 60 * 60 * 1000

export function marketingPlans(catalog: PricingCatalog): PricingPlan[] {
  return catalog.plans.map((plan) => ({
    key: plan.key,
    name: plan.name,
    type: plan.type,
    credits: plan.credits,
    creditExpiryDays: plan.creditExpiryDays,
    features: plan.features,
    maxSeats: plan.features.maxSeats,
    storageGb: plan.features.storageGb,
    highlighted: plan.key === 'pro',
    prices: planPrices(catalog, plan.id),
  }))
}

/** 一个套餐的价格：同周期、同币种有多个渠道时只留第一笔 */
function planPrices(catalog: PricingCatalog, planId: string) {
  return catalog.prices
    .filter((price) => price.planId === planId)
    .filter(
      (price, index, prices) =>
        prices.findIndex(
          (other) => other.interval === price.interval && other.currency === price.currency,
        ) === index,
    )
}

/**
 * 访客在定价页能看到的价格：订阅为月付、年付两种切换各自显示的那一笔（只有一种周期时两种切换显示同一笔，只算一笔），
 * 积分包一笔。结构化报价只输出这些，与页面金额一致。`available`：同一笔价格有任一渠道可买即为可买。
 */
export function displayedPrices(catalog: PricingCatalog, plan: PricingCatalog['plans'][number]) {
  const shown = { type: plan.type, prices: planPrices(catalog, plan.id) }
  const prices =
    plan.type === 'subscription'
      ? (['month', 'year'] as const).map(
          (interval) => subscriptionDisplayPrice(shown, interval)?.price,
        )
      : [planPrice(shown, 'month')]
  return [...new Set(prices)]
    .filter((price) => price !== undefined)
    .map((price) => ({
      ...price,
      available: catalog.prices.some(
        (other) =>
          other.available &&
          other.planId === plan.id &&
          other.interval === price.interval &&
          other.currency === price.currency &&
          other.amount === price.amount,
      ),
    }))
}

export type PricingFeature =
  | { key: 'maxSeats' | 'storageGb' | 'maxConcurrentTasks'; value: number }
  | { key: 'publicApi' | 'priorityQueue' | 'watermark'; value: boolean }
  | { key: 'models'; value: readonly string[] }

/** Stable keys let each UI localize labels without hardcoding plan-specific promises. */
export function pricingFeatures(features: PlanFeatures): PricingFeature[] {
  return [
    { key: 'maxSeats', value: features.maxSeats },
    { key: 'storageGb', value: features.storageGb },
    { key: 'maxConcurrentTasks', value: features.maxConcurrentTasks },
    { key: 'publicApi', value: features.publicApi },
    { key: 'priorityQueue', value: features.priorityQueue },
    { key: 'watermark', value: features.watermark },
    { key: 'models', value: features.models },
  ]
}

export function groupPricingPlans<T extends { readonly type: 'subscription' | 'credit_pack' }>(
  plans: readonly T[],
) {
  return {
    subscriptions: plans.filter((plan) => plan.type === 'subscription'),
    creditPacks: plans.filter((plan) => plan.type === 'credit_pack'),
  }
}

/** 套餐分组决定首屏文案：只有一种类型时不提叠加使用 */
export type PricingKind = 'both' | 'subscriptions' | 'packs'

/** 目录实际的套餐类型；目录为空时没有类型 */
export function pricingKind(
  plans: readonly { readonly type: 'subscription' | 'credit_pack' }[],
): PricingKind | undefined {
  const { subscriptions, creditPacks } = groupPricingPlans(plans)
  if (subscriptions.length > 0 && creditPacks.length > 0) return 'both'
  if (subscriptions.length > 0) return 'subscriptions'
  return creditPacks.length > 0 ? 'packs' : undefined
}

export function pricingForInterval<P extends { readonly interval: BillingInterval | null }>(
  plan: { readonly type: 'subscription' | 'credit_pack'; readonly prices: readonly P[] },
  interval: BillingInterval,
): P[] {
  return plan.prices.filter(
    (price) => price.interval === (plan.type === 'subscription' ? interval : null),
  )
}

/** 当前周期展示的价格：积分包只有一次性价格，不随月付/年付切换变化 */
export function planPrice<P extends { readonly interval: BillingInterval | null }>(
  plan: { readonly type: 'subscription' | 'credit_pack'; readonly prices: readonly P[] },
  interval: BillingInterval,
): P | undefined {
  return pricingForInterval(plan, interval)[0]
}

/**
 * 订阅卡展示的价格：当前周期没有价格时显示另一周期的那一笔，周期随之改变。
 * 年付模式下只有月价的套餐标记 `monthlyOnly`；月付模式下只有年价的套餐直接显示年价与年付周期。
 */
export function subscriptionDisplayPrice<P extends { readonly interval: BillingInterval | null }>(
  plan: { readonly type: 'subscription' | 'credit_pack'; readonly prices: readonly P[] },
  interval: BillingInterval,
): { price: P; interval: BillingInterval; monthlyOnly: boolean } | undefined {
  const price = planPrice(plan, interval)
  if (price) return { price, interval, monthlyOnly: false }
  const other = interval === 'year' ? 'month' : 'year'
  const fallback = planPrice(plan, other)
  return fallback ? { price: fallback, interval: other, monthlyOnly: other === 'month' } : undefined
}

/**
 * 年付相对 12 个月月付的节省比例（同币种比较）。各套餐比例不同时 `uniform` 为 false，
 * 标签改为「最高省」；没有可比价格时 `max` 为 0。
 */
export function yearlySavings(subscriptions: readonly Pick<PricingPlan, 'prices'>[]): {
  max: number
  uniform: boolean
} {
  const percents = new Set<number>()
  for (const plan of subscriptions) {
    for (const year of plan.prices.filter((price) => price.interval === 'year')) {
      const month = plan.prices.find(
        (price) => price.interval === 'month' && price.currency === year.currency,
      )
      if (!month || month.amount <= 0) continue
      percents.add(Math.round((1 - year.amount / (month.amount * 12)) * 100))
    }
  }
  return { max: Math.max(0, ...percents), uniform: percents.size <= 1 }
}

/** 积分包有效期：全部长期有效时为 null，否则取最短天数，规则说明不夸大有效期 */
export function packExpiryDays(
  packs: readonly Pick<PricingPlan, 'creditExpiryDays'>[],
): number | null {
  const days = packs
    .map((pack) => pack.creditExpiryDays)
    .filter((value): value is number => value !== null)
  return days.length ? Math.min(...days) : null
}

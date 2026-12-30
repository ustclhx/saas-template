import type { Page } from '@playwright/test'
import { examplePricingCatalog } from '../scripts/pricing-snapshot.ts'
import { PRICING_KINDS } from './pricing-kind.ts'

export type Kind = (typeof PRICING_KINDS)[number]

const types = {
  both: ['subscription', 'credit_pack'],
  subscriptions: ['subscription'],
  packs: ['credit_pack'],
} as const satisfies Record<Kind, readonly string[]>

/** 定价页目录区到了某个状态（features/marketing/pricing-frame.tsx 的 PricingBody） */
export const pricingArea = (page: Page, state: 'loading' | 'ready' | 'unavailable') =>
  page.locator(`[data-pricing-state="${state}"]`)

/** 拦下定价目录读取，由用例决定结果；其他 server function 照常 */
export async function routePricing(
  page: Page,
  read: () => object | undefined | Promise<object | undefined>,
) {
  await page.route('**/_serverFn/**', async (route) => {
    const id = new URL(route.request().url()).pathname.split('/_serverFn/')[1] ?? ''
    if (!Buffer.from(id, 'base64url').toString().includes('getMarketingPricing'))
      return route.continue()
    const catalog = await read()
    if (catalog) await route.fulfill({ json: { result: catalog, context: {} } })
    else await route.abort()
  })
}

/** 项目的示例目录里属于这种类型的部分，按正式目录返回 */
export function catalogOf(kind: Kind) {
  const { plans, prices } = examplePricingCatalog()
  const kept = plans.filter((plan) => types[kind].some((type) => type === plan.type))
  return {
    plans: kept,
    prices: prices.filter((price) => kept.some((plan) => plan.id === price.planId)),
    providers: [{ id: 'stripe', available: true }],
  }
}

/** 本项目的示例目录凑得出的套餐类型：只算有价格的套餐，免费档不算在卖订阅。只卖积分包的项目只有 `packs` */
export function availableKinds() {
  const { plans, prices } = examplePricingCatalog()
  const sold = plans.filter((plan) => prices.some((price) => price.planId === plan.id))
  return PRICING_KINDS.filter((kind) =>
    types[kind].every((type) => sold.some((plan) => plan.type === type)),
  )
}

/** 固定的有订阅目录：与项目自己卖什么无关 */
export const SUBSCRIPTION_CATALOG = {
  plans: [
    {
      id: 'e2e-basic',
      key: 'e2e-basic',
      name: 'E2E Basic',
      type: 'subscription',
      credits: 100,
      creditExpiryDays: null,
      features: {
        models: [],
        maxConcurrentTasks: 1,
        maxSeats: 1,
        storageGb: 1,
        publicApi: false,
        priorityQueue: false,
        watermark: false,
      },
    },
  ],
  prices: [
    {
      id: 'e2e-basic-month',
      planId: 'e2e-basic',
      provider: 'stripe',
      interval: 'month',
      amount: 900,
      currency: 'USD',
      active: true,
      available: true,
    },
  ],
  providers: [{ id: 'stripe', available: true }],
}

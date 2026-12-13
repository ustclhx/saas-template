import { type Database, plan, planPrice } from '@saas/db'
import { asc, desc, eq } from 'drizzle-orm'
import { readProjectPricingData } from './pricing-catalog.project.ts'
import type { PricingCatalog } from './pricing-data.ts'

/** 公开展示只保留有效价格；支付可用性由每次请求的运行时配置决定。 */
export async function readPricingCatalog(db: Database): Promise<PricingCatalog> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      read(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Pricing database timeout')), 3000)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }

  async function read(): Promise<PricingCatalog> {
    const [plans, prices, project] = await Promise.all([
      db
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
        .orderBy(asc(plan.sort)),
      db
        .select()
        .from(planPrice)
        .where(eq(planPrice.active, true))
        .orderBy(desc(planPrice.createdAt), desc(planPrice.id)),
      readProjectPricingData(db),
    ])
    return {
      plans,
      prices: prices
        .filter((price) => plans.some((plan) => plan.id === price.planId))
        .map(({ providerPriceId, createdAt: _createdAt, updatedAt: _updatedAt, ...price }) => ({
          ...price,
          available:
            Boolean(providerPriceId) &&
            !providerPriceId.startsWith('unsynced:') &&
            price.currency.toUpperCase() === 'USD',
        })),
      // 母版没有附加数据时不写这个键，缓存与快照内容与以前相同
      ...(project === undefined ? {} : { project }),
    }
  }
}

import { createPaymentRuntime } from '@saas/billing'
import type { WebRuntime } from '../../server/runtime.ts'
import { templateConfig } from '../../server/template-config.ts'
import { readinessOrClosed } from '../billing/payment-readiness.server.ts'
import { pricingCache } from './pricing-cache.server.ts'
import { pricingSnapshot } from './pricing-snapshot.ts'

/** 只有公开目录可跨请求复用，支付可用性始终按当前请求计算。 */
export async function readMarketingPricing(
  runtime: Pick<WebRuntime, 'publicDb' | 'config' | 'cache' | 'background'>,
) {
  const catalog = await pricingCache.read(runtime, pricingSnapshot)
  // 公开页面保留定价内容，支付未配置或配置错误时关闭全部购买入口。
  const providers = readinessOrClosed(() =>
    createPaymentRuntime(runtime.config, templateConfig.billing.providers, {
      appId: templateConfig.billing.appId,
      cache: runtime.cache,
    }),
  )
  return {
    ...catalog,
    providers,
    prices: catalog.prices.map((price) => ({
      ...price,
      available: price.available && providers.some((p) => p.id === price.provider && p.available),
    })),
  }
}

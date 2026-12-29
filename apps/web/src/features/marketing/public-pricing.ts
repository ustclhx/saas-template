interface PublicPricingConfig {
  readonly marketing: { readonly enabled: boolean; readonly pricingPreview: boolean }
  readonly billing: { readonly enabled: boolean }
}

/**
 * 有没有公开定价页，全站只在这里判断（openspec add-local-demo-mode design 决策 3）：`live` 正在收费，
 * `preview` 没开收费、只读的预告价格，`null` 没有这一页。
 */
export function publicPricing(config: PublicPricingConfig): 'live' | 'preview' | null {
  if (!config.marketing.enabled) return null
  if (config.billing.enabled) return 'live'
  return config.marketing.pricingPreview ? 'preview' : null
}

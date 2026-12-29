import { localePath, requestLocaleRouting } from '../i18n/locale-url.ts'

interface PricingConfig {
  readonly marketing: { readonly enabled: boolean }
  readonly billing: { readonly enabled: boolean }
  readonly i18n: {
    readonly enabled: boolean
    readonly locales: readonly string[]
    readonly defaultLocale: string
  }
  readonly seo: {
    readonly linking: { readonly sites: Parameters<typeof requestLocaleRouting>[2] }
  }
}

/**
 * 这个访问域名下的全部定价页地址，空数组表示没有定价页（计费或营销页关闭，路由返回 404）。
 * 由健康接口给出，发布后检查据此逐个核对，也据此判断该不该跳过（scripts/deploy/check-pricing-html.mjs）。
 */
export function pricingAddresses(url: URL, config: PricingConfig): string[] {
  if (!config.billing.enabled || !config.marketing.enabled) return []
  if (!config.i18n.enabled) return ['/pricing']
  const { locales, defaultLocale } = requestLocaleRouting(
    url,
    config.i18n,
    config.seo.linking.sites,
  )
  return locales.map((locale) => localePath('/pricing', locale, defaultLocale))
}

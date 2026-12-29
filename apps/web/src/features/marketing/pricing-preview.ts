import type { LocalizedText } from '@saas/config'

/** 月付与年付至少写一个，或者只写一次性价格，不能混写；整数，最小货币单位 */
export type PricingPreviewPrice =
  | { readonly month: number; readonly year?: number; readonly once?: never }
  | { readonly year: number; readonly month?: never; readonly once?: never }
  | { readonly once: number; readonly month?: never; readonly year?: never }

export interface PricingPreviewPlan {
  /** 同一种语言里各项不能重名 */
  readonly name: LocalizedText
  readonly price: PricingPreviewPrice
  /** 包含什么，逐条列出 */
  readonly items: readonly LocalizedText[]
  /** 标出推荐的一项 */
  readonly highlighted?: boolean
}

export interface PricingPreview {
  /** 三位币种代码，如 `usd` */
  readonly currency: string
  readonly plans: readonly PricingPreviewPlan[]
}

/** 一项要写在页面上的全部金额；免费的一项只显示一个 0 */
export function previewAmounts(price: PricingPreviewPrice): number[] {
  const amounts = price.once !== undefined ? [price.once] : [price.month, price.year]
  const written = amounts.filter((amount) => amount !== undefined)
  return written.length > 0 && written.every((amount) => amount === 0) ? [0] : written
}

const FILE = 'apps/web/src/features/marketing/pricing-preview.project.ts'

/** 打开预告时核对内容，不合格就停下（加载 Vite 配置时执行，开发与两种构建都经过） */
export function assertPricingPreview(
  preview: PricingPreview | null,
  config: {
    readonly marketing: { readonly pricingPreview: boolean }
    readonly i18n: {
      readonly enabled: boolean
      readonly locales: readonly string[]
      readonly defaultLocale: string
    }
  },
): void {
  if (!config.marketing.pricingPreview) return
  const fail: (message: string) => never = (message) => {
    throw new Error(`打开了预告价格（marketing.pricingPreview），但 ${FILE} ${message}`)
  }
  if (!preview?.plans.length) fail('还没有内容：至少写一项，或把开关关掉')
  const { i18n } = config
  const locales = i18n.enabled ? i18n.locales : [i18n.defaultLocale]
  const written = (text: LocalizedText, locale: string) =>
    (typeof text === 'string' ? text : (text as Record<string, string>)[locale])?.trim()
  const currency = String(preview.currency).toUpperCase()
  if (!Intl.supportedValuesOf('currency').includes(currency))
    fail(`的币种 ${preview.currency} 不存在：写三位币种代码，如 usd`)
  // 页面按百分之一换算金额，日元这类没有小数的币种会显示错
  const { maximumFractionDigits } = new Intl.NumberFormat('en', {
    style: 'currency',
    currency,
  }).resolvedOptions()
  if (maximumFractionDigits !== 2)
    fail(`的币种 ${preview.currency} 用不了：只支持有两位小数的币种，如 usd`)
  const names = new Map<string, number>()
  for (const [index, plan] of preview.plans.entries()) {
    const where = `的第 ${index + 1} 项`
    const periods = (['month', 'year'] as const).filter((key) => plan.price[key] !== undefined)
    if (plan.price.once !== undefined && periods.length > 0)
      fail(
        `${where}同时写了 once 和 ${periods.join('、')}：一次性价格只留 once，按月按年只留 month、year`,
      )
    const amounts = previewAmounts(plan.price)
    if (amounts.length === 0) fail(`${where}没有价格`)
    if (amounts.some((amount) => !Number.isSafeInteger(amount) || amount < 0))
      fail(`${where}金额要写成不小于 0 的整数（最小货币单位，1900 即 $19）`)
    if (plan.items.length === 0) fail(`${where}没有写包含什么`)
    for (const text of [plan.name, ...plan.items]) {
      const lacking = locales.filter((locale) => !written(text, locale))
      if (lacking.length > 0) fail(`${where}缺少这些语言的文字：${lacking.join('、')}`)
    }
    for (const locale of locales) {
      const key = `${locale} ${written(plan.name, locale)}`
      const same = names.get(key)
      if (same !== undefined)
        fail(
          `${where}与第 ${same} 项在 ${locale} 里重名「${written(plan.name, locale)}」：改成不同的名称`,
        )
      names.set(key, index + 1)
    }
  }
}

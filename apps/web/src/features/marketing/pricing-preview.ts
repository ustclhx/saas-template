import type { LocalizedText } from '@saas/config'

/** 月付与年付至少写一个，或者只写一次性价格；整数，最小货币单位 */
export type PricingPreviewPrice =
  | { readonly month: number; readonly year?: number }
  | { readonly year: number; readonly month?: undefined }
  | { readonly once: number }

export interface PricingPreviewPlan {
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
  const amounts = 'once' in price ? [price.once] : [price.month, price.year]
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
  const missing = (text: LocalizedText) =>
    locales.filter(
      (locale) =>
        !(typeof text === 'string' ? text : (text as Record<string, string>)[locale])?.trim(),
    )
  // 页面按百分之一换算金额，日元这类没有小数的币种会显示错
  const digits = /^[a-z]{3}$/i.test(preview.currency)
    ? new Intl.NumberFormat('en', {
        style: 'currency',
        currency: preview.currency,
      }).resolvedOptions().maximumFractionDigits
    : undefined
  if (digits !== 2) fail(`的币种 ${preview.currency} 用不了：写有两位小数的三位代码，如 usd`)
  for (const [index, plan] of preview.plans.entries()) {
    const where = `的第 ${index + 1} 项`
    const amounts = previewAmounts(plan.price)
    if (amounts.length === 0) fail(`${where}没有价格`)
    if (amounts.some((amount) => !Number.isSafeInteger(amount) || amount < 0))
      fail(`${where}金额要写成不小于 0 的整数（最小货币单位，1900 即 $19）`)
    if (plan.items.length === 0) fail(`${where}没有写包含什么`)
    for (const text of [plan.name, ...plan.items]) {
      const lacking = missing(text)
      if (lacking.length > 0) fail(`${where}缺少这些语言的文字：${lacking.join('、')}`)
    }
  }
}

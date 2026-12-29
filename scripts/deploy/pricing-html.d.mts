/** 结构化数据里的全部报价金额，如 ['19.00', '190.00'] */
export function offerPrices(html: string): string[]
/** `lang` 是这个入口应有的语言 */
export function inspectPricingHtml(html: string, lang: string): { empty?: true; problem?: string }

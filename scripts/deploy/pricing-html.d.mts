/** 结构化数据里的全部报价金额，如 ['19.00', '190.00'] */
export function offerPrices(html: string): string[]
/** 没开收费的页面上不该有的购买入口与报价；没有就是空数组 */
export function purchaseSignals(html: string): string[]
/** `lang` 是这个入口应有的语言；`preview` 是它该不该显示预告价格 */
export function inspectPricingHtml(
  html: string,
  lang: string,
  preview?: boolean,
): { empty?: true; problem?: string }

export function visibleText(html: string): string
/** 结构化数据里的全部报价金额，如 ['19.00', '190.00'] */
export function offerPrices(html: string): string[]
export function inspectPricingHtml(html: string): { empty?: true; problem?: string }

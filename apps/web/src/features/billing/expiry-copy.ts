import { m } from '../../paraglide/messages.js'

// 积分有效期的说法只在这里按有效期取文案（credit-expiry-copy.test.ts 守护）：积分包有效期由套餐
// creditExpiryDays 决定，衍生项目可以改，「不过期」只能在有效期为空时出现。页面不直接调用这些「不过期」文案。

/** 账单页积分包有效期（余额卡片、购买选项） */
export function billingPackExpiry(days: number | null): string {
  return days === null
    ? m.billing_page_pack_permanent()
    : m.billing_page_pack_expiry({ count: days })
}

/** 定价页单个积分包的有效期 */
export function pricingPackExpiry(days: number | null): string {
  return days === null
    ? m.pricing_page_pack_permanent()
    : m.pricing_page_pack_expiry({ count: days })
}

/**
 * 定价页积分包的整体说法；`packExpiry` 为 null 表示全部积分包都没有有效期（packExpiryDays），
 * 有任何一个有期限就按最短期限说，不做统一的永久承诺
 */
export function pricingPacksCopy(packExpiry: number | null) {
  return packExpiry === null
    ? {
        title: m.pricing_page_fact_pack_title(),
        desc: m.pricing_page_fact_pack_desc(),
        group: m.pricing_page_packs_desc(),
      }
    : {
        title: m.pricing_page_fact_pack_title_expiry(),
        desc: m.pricing_page_fact_pack_desc_expiry({ count: packExpiry }),
        group: m.pricing_page_packs_desc_expiry(),
      }
}

/** 用量页积分批次的到期列 */
export function batchExpiry<T>(
  expiresAt: T | null | undefined,
  format: (value: T) => string,
): string {
  return expiresAt ? format(expiresAt) : m.usage_page_no_expiry()
}

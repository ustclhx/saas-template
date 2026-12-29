import type { PricingPreview } from './pricing-preview.ts'

/**
 * 预告价格表的内容：没开收费（`billing.enabled: false`）又打开 `marketing.pricingPreview` 时，由 /pricing 显示。
 * 写本产品自己打算收的价格，每张卡一项；金额是整数的最小货币单位（1900 即 $19），0 表示免费。例如：
 *
 *   {
 *     currency: 'usd',
 *     plans: [
 *       {
 *         name: { en: 'Pro', zh: '专业版' },
 *         highlighted: true,
 *         price: { month: 1900, year: 19000 },
 *         items: [{ en: '500 exports a month', zh: '每月导出 500 次' }],
 *       },
 *       { name: { en: 'Lifetime', zh: '买断版' }, price: { once: 9900 }, items: [{ en: 'All features', zh: '全部功能' }] },
 *     ],
 *   }
 *
 * 只有定价页加载它，不进首页。打开开关却没填、缺语言或金额不对时，构建会停下并指出是哪一项。
 * 本文件归项目所有，template-sync 不覆盖；从本项目再生成新项目时清空。
 */
export const PROJECT_PRICING_PREVIEW: PricingPreview | null = null

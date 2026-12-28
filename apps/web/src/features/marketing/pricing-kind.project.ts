import type { PricingKind } from './pricing-data.ts'

/**
 * 本项目卖哪几类套餐：`both` 订阅与积分包都有，`subscriptions` 只有订阅，`packs` 只有积分包。
 * 本文件归项目所有，template-sync 不覆盖。
 *
 * 定价页读到真实目录之前（预渲染的 HTML、加载中、读取失败）按它显示标题与说明；与实际套餐不一致时，
 * 标题会在目录到达后变一次，服务端刷新目录时记 `pricing.kind_mismatch` 警告。
 */
export const PROJECT_PRICING_KIND: PricingKind = 'both'

import { templateConfig } from '../../server/template-config.ts'
import { publicPricing } from './public-pricing.ts'

/**
 * 本项目的定价页模式。浏览器生产构建把它换成固定值（scripts/client-pricing-mode.ts），走不到的分支连同
 * 预告页一起删掉；浏览器会加载的代码用它，不直接调用 publicPricing()。
 */
export const PRICING_MODE: ReturnType<typeof publicPricing> = publicPricing(templateConfig)

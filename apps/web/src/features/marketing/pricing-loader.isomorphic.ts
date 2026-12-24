import { createIsomorphicFn } from '@tanstack/react-start'
import { templateConfig } from '../../server/template-config.ts'
import { isPricingPrerendered } from './prerender.ts'
import { getMarketingPricing } from './pricing.functions.ts'

type LoadedPricing = Awaited<ReturnType<typeof getMarketingPricing>> & {
  /** 还没读过目录：水合后立即读一次（pricing-live.ts） */
  readonly unread?: true
}

/** 预渲染定价页的取数结果：不含任何套餐、金额与可买状态 */
export const unreadPricing: LoadedPricing = {
  plans: [],
  prices: [],
  providers: [],
  snapshot: true,
  unread: true,
}

/**
 * 定价页的取数。页面在预渲染清单里时，服务端渲染一律不读目录：构建环境连着有数据的数据库或缓存，也不会把当时的
 * 金额写进静态页。浏览器里的站内跳转、重试照常读取。不在清单里的项目，服务端照常读取。
 */
export const loadPricing: () => LoadedPricing | Promise<LoadedPricing> = createIsomorphicFn()
  .server(() => (isPricingPrerendered(templateConfig) ? unreadPricing : getMarketingPricing()))
  .client(() => getMarketingPricing())

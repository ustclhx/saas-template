import { createIsomorphicFn } from '@tanstack/react-start'
import { templateConfig } from '../../server/template-config.ts'
import { timedRead } from '../app-shell/timed-read.ts'
import { isPricingPrerendered } from './prerender.ts'
import { getMarketingPricing } from './pricing.functions.ts'
import { LIVE_PRICING_READ_TIMEOUT_MS } from './pricing-live.ts'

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
 * 浏览器里的读取（站内跳转、出错后重新加载）：与打开后的读取同一个时限，离开页面时取消。
 * 超时按「还没有正式目录」返回，页面显示加载态并按 pricing-live.ts 继续重读，不停在等待里；其他错误照常抛出。
 */
export async function readPricingInBrowser(leave: AbortSignal): Promise<LoadedPricing> {
  let request: AbortSignal | undefined
  try {
    return await timedRead(
      (signal) => {
        request = signal
        return getMarketingPricing({ signal })
      },
      LIVE_PRICING_READ_TIMEOUT_MS,
      leave,
    )
  } catch (error) {
    if (leave.aborted || !request?.aborted) throw error
    return { plans: [], prices: [], providers: [], snapshot: true }
  }
}

/**
 * 定价页的取数。页面在预渲染清单里时，服务端渲染一律不读目录：构建环境连着有数据的数据库或缓存，也不会把当时的
 * 金额写进静态页。浏览器里照常读取。不在清单里的项目，服务端照常读取。
 */
export const loadPricing: (leave: AbortSignal) => LoadedPricing | Promise<LoadedPricing> =
  createIsomorphicFn()
    .server((_leave: AbortSignal) =>
      isPricingPrerendered(templateConfig) ? unreadPricing : getMarketingPricing(),
    )
    .client(readPricingInBrowser)

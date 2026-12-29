import { createIsomorphicFn } from '@tanstack/react-start'
import { timedRead } from '../app-shell/timed-read.ts'
import { getMarketingPricing } from './pricing.functions.ts'
import { LIVE_PRICING_READ_TIMEOUT_MS } from './pricing-live.ts'

type LoadedPricing = Awaited<ReturnType<typeof getMarketingPricing>> & {
  /** 还没读过目录：水合后立即读一次（pricing-live.ts） */
  readonly unread?: true
}

/** 浏览器里读取失败时的取数结果：不含任何套餐、金额与可买状态 */
export const unreadPricing: LoadedPricing = {
  plans: [],
  prices: [],
  providers: [],
  snapshot: true,
  unread: true,
}

/**
 * 浏览器里的读取（站内跳转、出错后重新加载）：与打开后的读取同一个时限，离开页面时取消。
 * 超时按「还没有正式目录」返回，页面显示加载态并按 pricing-live.ts 继续重读，不停在等待里。
 * 其他失败按「还没读过」返回，与直接打开时读取失败走同一条路：先自动重读，仍不行再在页面里提示重试，
 * 目录区一直是同一个元素，读屏能播报，重试后焦点不丢。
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
    if (leave.aborted) throw error
    if (!request?.aborted) return unreadPricing
    return { plans: [], prices: [], providers: [], snapshot: true }
  }
}

/** 定价页的取数：服务端渲染时读目录，价格随 HTML 返回 */
export const loadPricing: (leave: AbortSignal) => Promise<LoadedPricing> = createIsomorphicFn()
  .server((_leave: AbortSignal) => getMarketingPricing())
  .client(readPricingInBrowser)

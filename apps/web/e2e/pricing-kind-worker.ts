import { getRequest } from '@tanstack/react-start/server'
import { PROJECT_PRICING_KIND as projectKind } from '../src/features/marketing/pricing-kind.project.ts'
import { loadPricing as loadProjectPricing } from '../src/features/marketing/pricing-loader.isomorphic.ts'
import { PRICING_KIND_PARAM, requestedPricingKind } from './pricing-kind.ts'

/**
 * 服务端：定价页每次渲染前按本次请求的地址更新（pricing-kind-fixture.ts）；e2e 串行执行，不会互相覆盖。
 * 带参数时固定返回「等不到正式目录」，页面从加载态开始，不取决于本地库里有没有套餐。
 */
export let PROJECT_PRICING_KIND = projectKind

export const loadPricing: typeof loadProjectPricing = async (leave) => {
  const { url } = getRequest()
  PROJECT_PRICING_KIND = requestedPricingKind(url, projectKind)
  if (new URL(url).searchParams.has(PRICING_KIND_PARAM))
    return { plans: [], prices: [], providers: [], snapshot: true }
  return loadProjectPricing(leave)
}

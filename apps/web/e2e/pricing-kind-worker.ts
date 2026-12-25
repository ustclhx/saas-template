import { getRequest } from '@tanstack/react-start/server'
import { PROJECT_PRICING_KIND as projectKind } from '../src/features/marketing/pricing-kind.project.ts'
import { loadPricing as loadProjectPricing } from '../src/features/marketing/pricing-loader.isomorphic.ts'
import { requestedPricingKind } from './pricing-kind.ts'

/** 服务端：定价页每次渲染前按本次请求的地址更新（pricing-kind-fixture.ts）；e2e 串行执行，不会互相覆盖 */
export let PROJECT_PRICING_KIND = projectKind

export const loadPricing: typeof loadProjectPricing = (leave, path) => {
  PROJECT_PRICING_KIND = requestedPricingKind(getRequest().url, projectKind)
  return loadProjectPricing(leave, path)
}

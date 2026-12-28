import { PROJECT_PRICING_KIND as projectKind } from '../src/features/marketing/pricing-kind.project.ts'
import { requestedPricingKind } from './pricing-kind.ts'

/** 浏览器端：整页打开时按当前地址取值（pricing-kind-fixture.ts） */
export const PROJECT_PRICING_KIND = requestedPricingKind(location.href, projectKind)

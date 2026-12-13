import type { ProjectPricingData } from './pricing-catalog.project.ts'
import type { PricingCatalog } from './pricing-data.ts'
import { pricingSnapshot } from './pricing-snapshot.ts'

/** 构建时读到的项目附加数据（pricing-catalog.project.ts），Vite 只注入服务端产物；客户端快照不含它。 */
declare const __PRICING_PROJECT_SNAPSHOT__: ProjectPricingData | undefined

const project =
  typeof __PRICING_PROJECT_SNAPSHOT__ === 'undefined' ? undefined : __PRICING_PROJECT_SNAPSHOT__

/** 服务端的完整构建快照：冷缓存时公开目录与项目附加数据都从这里回落。 */
export const serverPricingSnapshot: PricingCatalog =
  project === undefined ? pricingSnapshot : { ...pricingSnapshot, project }

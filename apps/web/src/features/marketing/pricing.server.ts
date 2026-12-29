import { createPaymentRuntime } from '@saas/billing'
import { LOCAL_DEMO } from '../../server/local-demo.ts'
import type { WebRuntime } from '../../server/runtime.ts'
import { templateConfig } from '../../server/template-config.ts'
import { readinessOrClosed } from '../billing/payment-readiness.server.ts'
import { pricingCache } from './pricing-cache.server.ts'
import type { ProjectPricingData } from './pricing-catalog.project.ts'
import type { PricingCatalog } from './pricing-data.ts'
import { serverPricingSnapshot } from './pricing-snapshot.server.ts'

type PricingRuntime = Pick<WebRuntime, 'db' | 'config' | 'cache' | 'background' | 'purchaseClosed'>

/** 演示没有数据库，直接用仓库示例，并且不开放购买；其他时候读缓存与业务库 */
const readCatalog: (
  runtime: Omit<PricingRuntime, 'config'>,
  options?: { refresh?: boolean },
) => Promise<PricingCatalog> = LOCAL_DEMO
  ? async () => serverPricingSnapshot
  : (runtime, options) => pricingCache.read(runtime, serverPricingSnapshot, options)

/**
 * 只有公开目录可跨请求复用，支付可用性始终按当前请求计算。
 * 等不到正式目录（pricing-cache.server.ts 的 read）、只能用构建快照时带 `snapshot: true`：快照里的价格来自构建期（部署构建没有业务库时是
 * 仓库示例），可买状态都未确认，因此不下发快照里的套餐与价格，免得示例金额作为数据写进 HTML。
 * 定价页据此先显示加载态并在水合后重新读取，结构化数据不输出套餐报价。
 * 项目附加数据（project）只在服务端使用，不进入公开响应。
 * `cachedOnly`：水合后的快重读只查内存与共享缓存，不调度读库（不唤醒数据库）。
 */
export async function readMarketingPricing(
  runtime: PricingRuntime,
  { cachedOnly = false }: { cachedOnly?: boolean } = {},
) {
  const cached = await readCatalog(runtime, { refresh: !cachedOnly })
  // 公开页面保留定价内容，支付未配置或配置错误时关闭全部购买入口。
  const providers = readinessOrClosed(() =>
    createPaymentRuntime(runtime.config, templateConfig.billing.providers, {
      appId: templateConfig.billing.appId,
      cache: runtime.cache,
    }),
  )
  if (cached === serverPricingSnapshot && !LOCAL_DEMO)
    return { plans: [], prices: [], providers, snapshot: true as const }
  const { project: _project, ...catalog } = cached
  return {
    ...catalog,
    providers,
    // 只在应用打不开时下发：报价照常显示，去应用的付费入口换成不可点的按钮
    ...(runtime.purchaseClosed && { purchaseClosed: true as const }),
    prices: catalog.prices.map((price) => ({
      ...price,
      available: price.available && providers.some((p) => p.id === price.provider && p.available),
    })),
  }
}

/** 项目附加数据的服务端读取：与公开目录同一份缓存与快照（pricing-catalog.project.ts）。 */
export async function readProjectPricing(
  runtime: Omit<PricingRuntime, 'config'>,
): Promise<ProjectPricingData | undefined> {
  return (await readCatalog(runtime)).project
}

import type { Database } from '@saas/db'

/**
 * 项目随公开定价目录一起缓存的服务端数据（例如按套餐附加的项目自有开放状态、价格说明）。
 * 本文件归项目所有，template-sync 不覆盖。
 *
 * readPricingCatalog 在同一次读库里调用 readProjectPricingData，结果和套餐、价格一起进入：
 * 共享缓存 `pricing:catalog:v1`、实例内存，以及构建快照的服务端副本（冷缓存首访也有这份数据）。
 * 它不下发浏览器：公开响应 readMarketingPricing 去掉它，构建快照的客户端副本也不含它；
 * 项目在服务端用 readProjectPricing(runtime)（pricing.server.ts）取用。
 * 读库受同一个 3 秒截止约束；这里抛错时整次目录刷新失败并保留原目录。
 *
 * 母版没有附加数据：类型为 undefined，目录和快照里都不出现这个键。
 */
export type ProjectPricingData = undefined

export async function readProjectPricingData(_db: Database): Promise<ProjectPricingData> {
  return undefined
}

import type { PricingReader } from './pricing-read.ts'

/**
 * 项目随公开定价目录一起缓存的服务端数据（例如按套餐附加的项目自有开放状态、价格说明）。
 * 本文件归项目所有，template-sync 不覆盖。
 *
 * readPricingCatalog 在同一个只读事务（同一数据库快照、带目录版本）里调用 readProjectPricingData，
 * 只能用传入的 `tx` 查询；结果和套餐、价格一起进入：
 * 共享缓存 `pricing:catalog:v1`、实例内存，以及构建快照的服务端副本。
 * 构建快照只有在构建期连得上数据库时才带这份数据：部署构建读不到库（只有仓库示例），或滚动升级时共享缓存里
 * 还是旧版本写入的目录，都没有 `project` 键。项目代码须把缺这个键当作「未确认」，不能当成「未开放」。
 * 它不下发浏览器：公开响应 readMarketingPricing 去掉它，构建快照的客户端副本也不含它；
 * 项目在服务端用 readProjectPricing(runtime)（pricing.server.ts）取用。
 * 读库受同一个 3 秒截止约束；这里抛错时整次目录刷新失败并保留原目录。
 *
 * 母版没有附加数据：类型为 undefined，目录和快照里都不出现这个键。
 */
export type ProjectPricingData = undefined

export async function readProjectPricingData(_tx: PricingReader): Promise<ProjectPricingData> {
  return undefined
}

/**
 * 应用区路径前缀：不加语言前缀，语言取自用户设置（design.md 决策 3、Non-Goals）。
 * vite.config.ts 据此配置 Paraglide 的 routeStrategies，因此这里不引用任何运行时模块。
 */
export const APP_AREA_PREFIXES = ['/app', '/account', '/admin', '/api'] as const

/**
 * 保证不存在的路径（不要为它新增路由）：后台守卫（admin/gate.ts）与语言守卫（i18n/gate.ts）把不该进入的应用区请求
 * 改写到这里，由应用渲染普通的 404 页面。渲染时原地址已不可见，按应用区处理（不输出 pvuv 配置，见 analytics/pvuv.ts）。
 */
export const NOT_FOUND_PATH = '/__not-found'

export function isAppAreaPath(pathname: string): boolean {
  return APP_AREA_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  )
}

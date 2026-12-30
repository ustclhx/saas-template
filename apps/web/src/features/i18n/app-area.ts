import { prefixLocale } from './locale-url.ts'

/**
 * 应用区路径前缀：不加语言前缀，语言取自用户设置（design.md 决策 3、Non-Goals）。
 * vite.config.ts 据此配置 Paraglide 的 routeStrategies，因此这里不引用任何运行时模块。
 */
export const APP_AREA_PREFIXES = ['/app', '/account', '/admin', '/api'] as const

export function isAppAreaPath(pathname: string): boolean {
  return APP_AREA_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  )
}

/** 带语言前缀的应用区地址（`/zh/app` 等，前缀忽略大小写）：没有这样的页面，服务端守卫与浏览器路由器都按这一条判断 */
export function isPrefixedAppAreaPath(pathname: string, locales: readonly string[]): boolean {
  const [, first = '', ...rest] = pathname.split('/')
  return prefixLocale(first, locales) !== undefined && isAppAreaPath(`/${rest.join('/')}`)
}

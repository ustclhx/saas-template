import { localePath, prefixLocale } from './locale-url.ts'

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

/** 保证不存在的路径（不要为它新增路由） */
export const NOT_FOUND_PATH = '/__not-found'

/** 路由器匹配时看到的一段：解一次百分号编码、去掉控制字符、不分大小写；解不开的按原样 */
function routeSegment(raw: string): string {
  try {
    // 路由器解码后会去掉控制字符，`/zh/acc%00ount` 也能打开账户页
    return decodeURI(raw)
      .replace(/\p{Cc}/gu, '')
      .toLowerCase()
  } catch {
    return raw.toLowerCase()
  }
}

/**
 * 带语言前缀的应用区地址（`/zh/app`、`/ZH/%61ccount`、`/zh//Account` 等路由器认得的写法）：没有这样的页面，
 * 返回前缀的语言；其他地址返回 undefined。服务端守卫、浏览器路由器与两边取语言都用这一个判断。
 */
export function prefixedAppAreaLocale(
  pathname: string,
  locales: readonly string[],
): string | undefined {
  const [first = '', second = ''] = pathname.split('/').filter(Boolean).map(routeSegment)
  return isAppAreaPath(`/${second}`) ? prefixLocale(first, locales) : undefined
}

/**
 * 上面这类地址在服务端改写到的 404 地址，带着该语言的前缀。Paraglide 只按全局默认语言认前缀，这里同样按它生成，
 * 不看站点默认语言，否则会取错语言。
 */
export function missingAppAreaPath(
  pathname: string,
  i18n: { readonly locales: readonly string[]; readonly defaultLocale: string },
): string | undefined {
  const locale = prefixedAppAreaLocale(pathname, i18n.locales)
  return locale && localePath(NOT_FOUND_PATH, locale, i18n.defaultLocale)
}

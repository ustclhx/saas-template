/**
 * pvuv 的路由段视图（无任何导入，浏览器门禁 pvuv-url.ts 与路径改写 pvuv-rewrite.ts 共用，轻量到可以静态加载）。
 * 同一次拆分、解码、去空段的结果同时供「是否上报」和「怎么改写」使用，两边不会对同一路径得出不同结论。
 */

export const PVUV_APP_AREA_PREFIXES = ['/app', '/account', '/admin', '/api'] as const

const LOCALE_LIKE = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})?$/i

/**
 * 路由判断用的单段：解码后转小写。段内编码的 `/`、`\`（如博客标签 `AI%2FML`）是数据，原样保留在段里，
 * 它不会等于任何固定路由名；只有无法解码的字节返回 null（按敏感处理）。
 */
export function routeSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw).toLowerCase()
  } catch {
    return null
  }
}

export interface PvuvRoute {
  /** 有无法解码的段或空段（连续斜杠，见 {@link hasEmptySegment}）：调用方不上报 */
  readonly malformed: boolean
  /** 去掉空段（重复斜杠、尾斜杠）后的原始段 */
  readonly raw: readonly string[]
  /** 与 raw 一一对应的解码后小写段；无法解码的为 null */
  readonly keys: readonly (string | null)[]
  /** 开头的语言段个数（0 或 1） */
  readonly localeLength: 0 | 1
}

/**
 * 路径里有空段：连续斜杠，开头或中间都算，结尾单个斜杠除外。正常页面不会产生这种地址，空段让「第几段是令牌」
 * 有多种对齐，按敏感处理（不上报、路径整条折叠），和无法解码的段一样。
 */
export function hasEmptySegment(pathname: string): boolean {
  const segments = pathname.split('/').slice(1)
  if (segments.at(-1) === '') segments.pop()
  return segments.includes('')
}

/** `locales` 不给时，形如语言代码的首段算语言前缀。 */
export function pvuvRoute(pathname: string, locales?: readonly string[]): PvuvRoute {
  const raw = pathname.split('/').filter(Boolean)
  const keys = raw.map(routeSegment)
  const first = keys[0] ?? ''
  const localeLength =
    first &&
    (locales ? locales.some((locale) => locale.toLowerCase() === first) : LOCALE_LIKE.test(first))
      ? 1
      : 0
  return { malformed: keys.includes(null) || hasEmptySegment(pathname), raw, keys, localeLength }
}

/** 从第 skip 段起，段是否依次等于 parts（小写） */
export function routeStartsWith(route: PvuvRoute, skip: number, parts: readonly string[]): boolean {
  return parts.every((part, index) => route.keys[skip + index] === part)
}

/**
 * 路径是否在前缀之下（前缀可多段，如 `/members/settings`）：前缀各段与路径段同一规范化（解码、小写）后逐段比较，
 * 原段与去掉语言前缀后的段都判断。
 */
export function routeHasPrefix(route: PvuvRoute, prefix: string): boolean {
  const parts = prefix.split('/').filter(Boolean).map(routeSegment)
  if (parts.length === 0 || parts.includes(null)) return false
  return [0, route.localeLength].some((skip) =>
    routeStartsWith(route, skip, parts as readonly string[]),
  )
}

/** 应用区（含语言前缀、编码、大小写变体）与无法判断的畸形路径（无法解码、连续斜杠）：不上报 */
export function isPvuvAppAreaPath(
  pathname: string,
  locales?: readonly string[],
  prefixes: readonly string[] = PVUV_APP_AREA_PREFIXES,
): boolean {
  const route = pvuvRoute(pathname, locales)
  if (route.malformed) return true
  // 应用区本不带语言前缀；带了也同样排除，所以原段与去前缀后的段都判断
  return prefixes.some((prefix) => routeHasPrefix(route, prefix))
}

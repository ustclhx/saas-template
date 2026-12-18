/**
 * pvuv 的路由段视图（无任何导入，浏览器门禁 pvuv-url.ts 与路径改写 pvuv-rewrite.ts 共用，轻量到可以静态加载）。
 * 同一次拆分、解码、去空段的结果同时供「是否上报」和「怎么改写」使用，两边不会对同一路径得出不同结论。
 */

export const PVUV_APP_AREA_PREFIXES = ['/app', '/account', '/admin', '/api'] as const

/**
 * 公开页中地址带令牌、一次性 id、回跳地址或错误信息的路由（可带语言前缀）：
 * - /reset-password?token=…：重置密码令牌
 * - /accept-invitation?id=…：空间邀请 id
 * - /login、/register?redirect=…：回跳地址可能带 /accept-invitation?id=…；?error=…
 * - /forgot-password：认证流程页，与上面同组处理
 * - /verify-email?error=…：Better Auth 校验令牌后重定向到这里
 * - /s/<类型>/<令牌>：分享页，令牌在路径里
 * 应用区（/app、/account、/admin、/api）整体不进 pvuv，见 {@link PVUV_APP_AREA_PREFIXES}。
 */
export const PVUV_SENSITIVE_PATHS = [
  '/reset-password',
  '/accept-invitation',
  '/login',
  '/register',
  '/forgot-password',
  '/verify-email',
  '/s',
] as const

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

/** 一段的可比较形式：原文与解码后（无法解码时只有原文） */
function segmentForms(segment: string): string[] {
  try {
    return [segment, decodeURIComponent(segment)]
  } catch {
    return [segment]
  }
}

/**
 * 两段是否算同一路由段：原文或解码后的任一形式，转小写或转大写后相等即算（`%41σ` 与 `%41Σ` 原文小写相等、
 * `%61pp` 与 `APP` 解码后相等、`100%` 与 `100%25` 交叉相等）。只会多判命中：用于敏感前缀与令牌模式时只多遮、不少遮。
 */
export function sameRouteSegment(a: string, b: string): boolean {
  const left = segmentForms(a)
  const right = segmentForms(b)
  return left.some((x) =>
    right.some((y) => x.toLowerCase() === y.toLowerCase() || x.toUpperCase() === y.toUpperCase()),
  )
}

/** `locales` 不给时，形如语言代码的首段算语言前缀。 */
export function pvuvRoute(pathname: string, locales?: readonly string[]): PvuvRoute {
  const raw = pathname.split('/').filter(Boolean)
  const keys = raw.map(routeSegment)
  const first = keys[0] ?? ''
  const localeLength =
    first &&
    (locales
      ? locales.some((locale) => sameRouteSegment(locale, raw[0] ?? ''))
      : LOCALE_LIKE.test(first))
      ? 1
      : 0
  return { malformed: keys.includes(null) || hasEmptySegment(pathname), raw, keys, localeLength }
}

/** 从第 skip 段起，路径段是否依次与 parts（按配置原样书写的固定段）是同一路由段（{@link sameRouteSegment}） */
export function routeStartsWith(route: PvuvRoute, skip: number, parts: readonly string[]): boolean {
  return parts.every((part, index) => {
    const segment = route.raw[skip + index]
    return segment !== undefined && sameRouteSegment(part, segment)
  })
}

/**
 * 路径在前缀之下时返回命中的起始段（0 或语言前缀长度），否则返回 -1。前缀可多段（如 `/members/settings`），
 * 各段按 {@link sameRouteSegment} 与路径段比较，原段与去掉语言前缀后的段都判断，原段优先。
 */
export function routePrefixAt(route: PvuvRoute, prefix: string): number {
  const parts = prefix.split('/').filter(Boolean)
  if (parts.length === 0) return -1
  for (const skip of new Set([0, route.localeLength]))
    if (routeStartsWith(route, skip, parts)) return skip
  return -1
}

/** 路径是否在前缀之下（见 {@link routePrefixAt}） */
export function routeHasPrefix(route: PvuvRoute, prefix: string): boolean {
  return routePrefixAt(route, prefix) >= 0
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

/**
 * 这个路径的页面不进 pvuv：应用区、畸形路径（{@link isPvuvAppAreaPath}）与敏感页（含语言前缀、编码与大小写变体）。
 * 浏览器门禁（pvuv-url.ts：不插入 f.js、不转发事件）与上报改写（pvuv-rewrite.ts：f.js 已在运行时客户端跳进来，
 * 当前地址 `u` 命中就丢弃整条事件）共用这一个判定。衍生项目加的多段敏感前缀（如 `/members/settings`）整段比较。
 */
export function isPvuvBlockedPath(
  pathname: string,
  locales?: readonly string[],
  appAreaPrefixes: readonly string[] = PVUV_APP_AREA_PREFIXES,
  sensitivePaths: readonly string[] = PVUV_SENSITIVE_PATHS,
): boolean {
  if (isPvuvAppAreaPath(pathname, locales, appAreaPrefixes)) return true
  const route = pvuvRoute(pathname, locales)
  return sensitivePaths.some((prefix) => routeHasPrefix(route, prefix))
}

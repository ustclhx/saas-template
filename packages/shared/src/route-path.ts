/**
 * 路由段视图（只导入项目的令牌参数清单，轻量到可以静态加载）：web 的 pvuv 门禁 pvuv-url.ts、路径改写 pvuv-rewrite.ts，
 * 与发给 Plausible、写进首触归因、上报 Sentry 的路径脱敏（analytics.ts、log.ts）共用，各通道认同一份带令牌的路由。
 * 同一次拆分、解码、去空段的结果同时供「是否上报」和「怎么改写」使用，两边不会对同一路径得出不同结论。
 */
import { projectTokenParams } from './token-params.project.ts'

export const PVUV_APP_AREA_PREFIXES = ['/app', '/account', '/admin', '/api'] as const

/**
 * 分享前缀：令牌在路径里（/s/<类型>/<令牌> 分享页、/share-card/<类型>/<令牌>.png 分享卡片图片）。
 * 固定参与敏感前缀判定，任何 `sensitivePaths` 配置都去不掉（见 {@link pvuvSensitivePrefixes}）。
 */
export const PVUV_SHARE_PATHS = ['/s', '/share-card'] as const

/**
 * 令牌在路径里的接口：文件分享链接、Better Auth 的重置密码邮件链接。接口地址不会成为统计里的页面，
 * 但出错时会作为请求地址上报 Sentry（{@link reportedPath}）。
 */
const API_TOKEN_PATHS = ['/api/files/shared', '/api/auth/reset-password'] as const

/**
 * 公开页中地址带令牌、一次性 id、回跳地址或错误信息的路由（可带语言前缀），默认的敏感前缀列表：
 * - /reset-password?token=…：重置密码令牌
 * - /accept-invitation?id=…：空间邀请 id
 * - /login、/register?redirect=…：回跳地址可能带 /accept-invitation?id=…；?error=…
 * - /forgot-password：认证流程页，与上面同组处理
 * - /verify-email?error=…：Better Auth 校验令牌后重定向到这里
 * - 分享前缀 {@link PVUV_SHARE_PATHS}：/s 分享页、/share-card 分享卡片图片，令牌在路径里
 * 应用区（/app、/account、/admin、/api）整体不进 pvuv，见 {@link PVUV_APP_AREA_PREFIXES}。
 */
export const PVUV_SENSITIVE_PATHS = [
  '/reset-password',
  '/accept-invitation',
  '/login',
  '/register',
  '/forgot-password',
  '/verify-email',
  ...PVUV_SHARE_PATHS,
] as const

/**
 * 实际生效的敏感前缀：分享前缀 ∪ 配置的列表。衍生项目传入的 `sensitivePaths` 替换默认列表时，分享前缀仍然生效，
 * 当前页在其下整条不上报、作为来源时折叠为 `/<前缀>/:token`。门禁（{@link isPvuvBlockedPath}）与改写（pvuv-rewrite.ts）都经过这里。
 */
export function pvuvSensitivePrefixes(configured: readonly string[]): string[] {
  return [...new Set([...PVUV_SHARE_PATHS, ...configured])]
}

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

/** 判定用归一化最多解码几轮：`%252F` 这类多重编码解到稳定为止，超过仍在变化按畸形处理 */
export const MAX_DECODE_ROUNDS = 10

/**
 * 判定用的归一化路由段（只用来判断是否上报、是否整条折叠，不改写上报值，所以博客标签 `AI%2FML` 这类合法的编码斜杠
 * 在上报值里保留原样）：整条路径反复解码到稳定（编码斜杠 `%2F` / `%2f`、多重编码 `%252F` 都还原成分隔符），
 * 反斜杠当斜杠，去掉空段与 `.`，按 `..` 回退上一段；保留大小写，比较时不区分（{@link sameRouteKey}）。
 * 无法解码的字节（`%ZZ`、不成 UTF-8 的 `%C0`）原样留下、其余照常解码（这类路径另由 {@link PvuvRoute.malformed} 按畸形处理）；
 * 解了 {@link MAX_DECODE_ROUNDS} 轮仍在变化时返回 null（畸形，按敏感处理）。
 */
export function pvuvRouteKeys(pathname: string): string[] | null {
  const text = decodeStable(pathname)
  if (text === null) return null
  const keys: string[] = []
  for (const segment of text.replaceAll('\\', '/').split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') keys.pop()
    else keys.push(segment)
  }
  return keys
}

/** 反复解码到稳定；解了 {@link MAX_DECODE_ROUNDS} 轮仍在变化时返回 null */
function decodeStable(value: string): string | null {
  let text = value
  for (let round = 0; ; round += 1) {
    const next = decodeValidRuns(text)
    if (next === text) return text
    if (round === MAX_DECODE_ROUNDS) return null
    text = next
  }
}

/** 解码一轮：连续的 `%XX` 整段解码，不成 UTF-8 的原样保留 */
function decodeValidRuns(text: string): string {
  return text.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
    try {
      return decodeURIComponent(run)
    } catch {
      return run
    }
  })
}

/** 两个归一化段是否相同：转小写或转大写后任一相等（`ſ` 与 `S`、`σ` 与 `Σ` 都算），只会多判命中 */
export function sameRouteKey(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase() || a.toUpperCase() === b.toUpperCase()
}

/** 归一化段的对齐起点：0，开头是语言段时再加 1 */
export function pvuvKeySkips(
  keys: readonly string[],
  locales: readonly string[] | undefined,
): number[] {
  const first = keys[0] ?? ''
  const localeLength =
    first &&
    (locales ? locales.some((locale) => sameRouteKey(locale, first)) : LOCALE_LIKE.test(first))
      ? 1
      : 0
  return [...new Set([0, localeLength])]
}

/**
 * 路径在前缀之下时，前缀结束于第几段（可能有多个：原段与去掉语言段后都判断）；不在前缀之下返回空数组。
 * 门禁（{@link isPvuvAppAreaPath}、{@link isPvuvBlockedPath}）与来源裁剪（pvuv-rewrite.ts）共用这一个比对：
 * 归一化段（{@link pvuvRouteKeys}，配置的前缀同样归一化，`/members/%2573ettings` 与 `/Members/Settings` 相同）
 * 与按段比较（原始段按 {@link sameRouteSegment}，衍生项目的多段前缀整段比较）任一命中即算，只多判命中。
 */
export function pvuvPrefixEnds(
  route: PvuvRoute,
  keys: readonly string[] | null,
  prefix: string,
  locales: readonly string[] | undefined,
): number[] {
  const ends = new Set<number>()
  const raw = prefix.split('/').filter(Boolean)
  if (raw.length > 0)
    for (const skip of new Set([0, route.localeLength]))
      if (routeStartsWith(route, skip, raw)) ends.add(skip + raw.length)
  const parts = pvuvRouteKeys(prefix) ?? raw
  if (keys && parts.length > 0)
    for (const skip of pvuvKeySkips(keys, locales))
      if (
        parts.every((part, index) => {
          const key = keys[skip + index]
          return key !== undefined && sameRouteKey(part, key)
        })
      )
        ends.add(skip + parts.length)
  return [...ends]
}

/**
 * 应用区（含语言前缀、编码、多重编码、编码斜杠、点段与大小写变体）与无法判断的畸形路径（无法解码、连续斜杠）：不上报。
 * 判定只看 {@link pvuvRouteKeys} 的归一化结果。
 */
export function isPvuvAppAreaPath(
  pathname: string,
  locales?: readonly string[],
  prefixes: readonly string[] = PVUV_APP_AREA_PREFIXES,
): boolean {
  const keys = pvuvRouteKeys(pathname)
  const route = pvuvRoute(pathname, locales)
  if (!keys || route.malformed) return true
  // 应用区本不带语言前缀；带了也同样排除，所以原段与去前缀后的段都判断。按段比较与归一化比较任一命中即算（pvuvPrefixEnds），只多拦
  return prefixes.some((prefix) => pvuvPrefixEnds(route, keys, prefix, locales).length > 0)
}

/**
 * 这个路径的页面不进 pvuv：应用区、畸形路径（{@link isPvuvAppAreaPath}）与敏感页，变体范围同上（判定只看 {@link pvuvRouteKeys}）。
 * 服务端是否输出 pvuv 配置（pvuv.ts，按实际请求路径）、浏览器门禁（pvuv-url.ts：不插入 f.js、不转发事件）、
 * 上报改写（pvuv-rewrite.ts：当前地址 `u` 命中就丢弃整条事件；来源等地址字段命中时裁到敏感前缀，按段规则对不齐时整条折叠）共用这一个判定。
 * 衍生项目加的多段敏感前缀（如 `/members/settings`）整段比较；分享前缀固定参与（{@link pvuvSensitivePrefixes}）。
 */
export function isPvuvBlockedPath(
  pathname: string,
  locales?: readonly string[],
  appAreaPrefixes: readonly string[] = PVUV_APP_AREA_PREFIXES,
  sensitivePaths: readonly string[] = PVUV_SENSITIVE_PATHS,
): boolean {
  if (isPvuvAppAreaPath(pathname, locales, appAreaPrefixes)) return true
  const keys = pvuvRouteKeys(pathname) ?? []
  const route = pvuvRoute(pathname, locales)
  return pvuvSensitivePrefixes(sensitivePaths).some(
    (prefix) => pvuvPrefixEnds(route, keys, prefix, locales).length > 0,
  )
}

/**
 * 前缀之后整段换成一个 `:token`（`/zh/s/sample/令牌` → `/zh/s/:token`）；段对不齐的写法（编码斜杠、多重编码、点段、连续斜杠）
 * 与解不到底的多重编码整条换成 `/:token`。不在任何前缀之下返回 null。
 */
function foldTokenPath(pathname: string, prefixes: readonly string[]): string | null {
  const keys = pvuvRouteKeys(pathname)
  if (!keys) return '/:token'
  const route = pvuvRoute(pathname)
  const stops = prefixes.flatMap((prefix) => pvuvPrefixEnds(route, keys, prefix, undefined))
  if (stops.length === 0) return null
  const aligned =
    !hasEmptySegment(pathname) &&
    keys.length === route.raw.length &&
    keys.every((key, index) => key.toLowerCase() === route.keys[index])
  if (!aligned) return '/:token'
  const stop = Math.min(...stops)
  return `/${[...route.raw.slice(0, stop), ...(route.raw.length > stop ? [':token'] : [])].join('/')}`
}

/** 分享页、分享卡片的脱敏路径，识别与结果都与 pvuv 的 rewritePvuvPath 相同；不是分享路径返回 null。 */
export function sharePath(pathname: string): string | null {
  return foldTokenPath(pathname, PVUV_SHARE_PATHS)
}

/** 错误上报用的请求路径：分享路径与令牌在路径里的接口都遮掉，其余原样。 */
export function reportedPath(pathname: string): string {
  return foldTokenPath(pathname, [...PVUV_SHARE_PATHS, ...API_TOKEN_PATHS]) ?? pathname
}

/** 分享页、分享卡片的路径（含语言前缀、大小写与编码变体，以及解不到底的多重编码）：与 {@link sharePath} 同一判定。 */
export function isSharePath(pathname: string): boolean {
  return sharePath(pathname) !== null
}

/** 统计来源参数：Plausible 地址与首触归因（analytics.ts）、pvuv（web 的 pvuv-rewrite.ts）都保留它们的值，只在这里定义。 */
export const UTM_PARAMS = [
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
] as const

/** pvuv 上报地址里保留的查询参数：`name` 保留该参数，`name=value` 只在值完全相同时保留 */
export const PVUV_KEPT_QUERY_PARAMS = [
  ...UTM_PARAMS,
  // f.js 在每页插入指向 `?__pvhp=1` 的隐藏链接识别爬虫，保留它 pvuv 才能剔除这部分流量。
  '__pvhp=1',
] as const

/** 统计会保留值的参数名（小写），不能用来带令牌 */
const STATS_PARAMS = new Set(
  [...UTM_PARAMS, ...PVUV_KEPT_QUERY_PARAMS].map((rule) => rule.replace(/=.*/, '').toLowerCase()),
)

/** 模板自带的令牌参数名；项目自己的登记在 token-params.project.ts */
const TEMPLATE_TOKEN_PARAMS = ['token', 'providerRef', 'subscription_id', 'ba_token'] as const
const TOKEN_PARAM_NAME = /^[A-Za-z_][A-Za-z0-9_-]*$/

/**
 * 查询参数里带令牌的地址，在「路径 + 查询」反复解码后的文本上匹配（不区分大小写）：
 * - 任何页面的 `token=`、`providerRef=`、`subscription_id=`、`ba_token=`：重置密码、临时对话 `/app/…/chat/context`、
 *   PayPal（含订阅）与 Stripe 支付回跳；
 * - 项目登记的参数名（`projectParams`），与上一条同样处理；
 * - 空间邀请 `/accept-invitation?id=…`，以及登录、注册页 `redirect=` 里套着的邀请、令牌或分享地址。
 * 参数名会拼进正则，不合格式的直接抛错，不忽略：忽略等于这个令牌继续被统计脚本读到。
 * 与统计保留的参数（{@link UTM_PARAMS}、{@link PVUV_KEPT_QUERY_PARAMS}）重名的同样抛错：那些通道会照常发送它的值。
 */
export function tokenQueryPattern(projectParams: readonly string[]): string {
  for (const name of projectParams) {
    if (!TOKEN_PARAM_NAME.test(name))
      throw new Error(
        `令牌参数名 ${JSON.stringify(name)} 不合格式：packages/shared/src/token-params.project.ts 里只写参数名，用字母、数字、_、-，以字母或 _ 开头`,
      )
    if (STATS_PARAMS.has(name.toLowerCase()))
      throw new Error(
        `令牌参数名 ${JSON.stringify(name)} 不能用：统计用它作来源字段，会保留它的值；令牌请换一个参数名，再登记到 packages/shared/src/token-params.project.ts`,
      )
  }
  const params = [...new Set([...TEMPLATE_TOKEN_PARAMS, ...projectParams])].join('|')
  return `[?&](?:${params})=|/accept-invitation/?\\?(?:[^#]*&)?id=|=(?:https?://[^/?&#]*)?(?:/[a-z]{2,3}(?:-[a-z0-9]{2,8})?)?(?:${PVUV_SHARE_PATHS.join('|')})/`
}

/** 实际生效的规则（模板 + 项目）。写成正则源文本：Cloudflare 的守门代码（web 的 analytics/head.ts）在浏览器里用同一份。 */
export const TOKEN_QUERY_PATTERN = tokenQueryPattern(projectTokenParams)
const TOKEN_QUERY = new RegExp(TOKEN_QUERY_PATTERN, 'i')

/** 当前地址带令牌（分享路径，或 {@link TOKEN_QUERY_PATTERN} 的查询参数）：自己读取地址的第三方脚本不能在这里运行。 */
export function isTokenAddress(pathname: string, search = ''): boolean {
  if (isSharePath(pathname)) return true
  if (!search) return false
  const text = decodeStable(pathname + search)
  return text === null || TOKEN_QUERY.test(text)
}

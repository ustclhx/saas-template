/**
 * pvuv 上报正文改写（纯函数，无任何导入；模板 saas-template 原样采纳，与 xuanxue-saas 共用）。
 *
 * f.js 的每个事件都带完整的 `location.href`（`u`）、上一个完整地址（`r`）与首次来源（`ft.r`），没有脱敏钩子。
 * 传输闸（pvuv-transport.ts）在请求离开浏览器前调用 {@link rewritePvuvReport}：
 * - 显式列出的地址字段改写：本站地址只留 origin + 脱敏路径 + 允许的查询参数（默认只有五个 utm_*），丢 hash；
 *   外站地址只留 origin；无法安全改写的字段删除。
 * - 其他任何位置出现像地址的值（带协议、`//`、以 `/` 开头、含 `://` 或含 `/…?…=`）：返回 null，整个请求丢弃。
 * - 正文不是 JSON、不是事件对象或事件数组：返回 null。
 * 路径脱敏：应用区只留前缀；令牌路径模式（默认 `/s/:type/:token`，可带语言前缀）折叠令牌段；
 * UUID 与长串不透明标识段折叠。
 */

export interface PvuvRewriteOptions {
  /** 当前访问地址的 origin（`location.origin`）；站内相对地址按它解析 */
  readonly origin: string
  /** 同属本站的其他主机（多站映射中的全部主机）：这些主机的地址同样保留脱敏路径，其余主机只留 origin */
  readonly hosts?: readonly string[]
  /**
   * 路径令牌折叠模式：按段匹配，字面段须相等，`:token` / `:id` 段折叠为 `:token`，其他 `:名` 段原样保留，
   * 模式之后的段一并丢弃；路径可带 {@link locales} 中的语言前缀。默认 {@link PVUV_TOKEN_PATHS}。
   */
  readonly tokenPaths?: readonly string[]
  /** 查询参数允许列表，默认 {@link PVUV_KEPT_QUERY_PARAMS} */
  readonly keptQueryParams?: readonly string[]
  /** 已配置的语言（`zh-Hant` 等，按小写与路径首段比较）；用于令牌路径的语言前缀 */
  readonly locales?: readonly string[]
  /** 要改写的地址字段（`u`、`ft.r`、`p.href` 这类点路径），默认 {@link PVUV_URL_FIELDS} */
  readonly urlFields?: readonly string[]
  /** 应用区路径前缀：只保留前缀本身，默认 {@link PVUV_APP_AREA_PREFIXES} */
  readonly appAreaPrefixes?: readonly string[]
}

export const PVUV_KEPT_QUERY_PARAMS = [
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
] as const

/**
 * f.js 2026-12 的地址字段：页面地址、上一个地址、首次来源、not_found 的来源、外链点击、文件下载；
 * `p.landing_path` 是模板 analyticsProps 给自定义事件加的首触落地路径。
 */
export const PVUV_URL_FIELDS = [
  'u',
  'r',
  'ft.r',
  'p.referrer',
  'p.href',
  'p.url',
  'p.landing_path',
] as const

export const PVUV_TOKEN_PATHS = ['/s/:type/:token'] as const
export const PVUV_APP_AREA_PREFIXES = ['/app', '/account', '/admin', '/api'] as const

const MAX_URL_LENGTH = 2048
const MAX_PARAM_LENGTH = 100
const MAX_EVENTS = 100
const MAX_DEPTH = 6
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const LOCALE_LIKE = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})?$/i
const ADDRESS_SCHEME = /^(?:https?|wss?|data|blob|javascript|file|mailto|about):/i

/**
 * 像地址的值：带常见协议、协议相对 `//`、以 `/` 或 `\` 开头，或正文中含 `://`、含 `/…?…=`。
 * 路径即使没有查询串也算（分享页的令牌就在路径里）。
 */
export function looksLikeAddress(value: unknown): boolean {
  if (typeof value !== 'string') return false
  const text = value.trim()
  return (
    ADDRESS_SCHEME.test(text) ||
    text.startsWith('/') ||
    text.startsWith('\\') ||
    text.includes('://') ||
    /\/[^\s?]*\?[^\s]*=/.test(text)
  )
}

/** 单段：UUID 与长串不透明标识（只含字母数字下划线、≥ 20 字符、字母数字混合）折叠；百分号编码的内容段保留 */
function maskSegment(segment: string): string {
  if (UUID.test(segment)) return ':token'
  if (
    segment.length >= 20 &&
    /^[A-Za-z0-9_]+$/.test(segment) &&
    /\d/.test(segment) &&
    /[a-z]/i.test(segment)
  )
    return ':token'
  return segment
}

function localePrefixLength(segments: readonly string[], locales?: readonly string[]): number {
  const first = segments[1] ?? ''
  if (!first) return 0
  if (locales) return locales.some((locale) => locale.toLowerCase() === first.toLowerCase()) ? 1 : 0
  return LOCALE_LIKE.test(first) ? 1 : 0
}

/** 路径脱敏（只处理 pathname，不含查询串与 hash） */
export function rewritePvuvPath(
  pathname: string,
  options: Pick<PvuvRewriteOptions, 'tokenPaths' | 'locales' | 'appAreaPrefixes'> = {},
): string {
  const path = pathname.startsWith('/') ? pathname : `/${pathname}`
  for (const prefix of options.appAreaPrefixes ?? PVUV_APP_AREA_PREFIXES)
    if (path === prefix || path.startsWith(`${prefix}/`)) return prefix
  const segments = path.split('/')
  // 先按原路径匹配令牌模式，再允许跳过一段语言前缀
  for (const skip of new Set([0, localePrefixLength(segments, options.locales)])) {
    for (const pattern of options.tokenPaths ?? PVUV_TOKEN_PATHS) {
      const parts = pattern.split('/').slice(1)
      const rest = segments.slice(1 + skip)
      if (rest.length < parts.length) continue
      const matched = parts.every((part, index) => part.startsWith(':') || part === rest[index])
      if (!matched) continue
      const head = segments.slice(0, 1 + skip)
      const body = parts.map((part, index) =>
        part === ':token' || part === ':id' ? ':token' : maskSegment(rest[index] ?? ''),
      )
      return [...head, ...body].join('/')
    }
  }
  return segments.map((segment, index) => (index === 0 ? segment : maskSegment(segment))).join('/')
}

/**
 * 改写一个地址：绝对地址只接受 http / https；本站主机留 origin + 脱敏路径 + 允许的查询参数，外站只留 origin；
 * 以 `/` 开头的站内路径结果仍是路径形式；hash 一律丢掉。无法安全改写时返回 null（调用方删除该字段）。
 */
export function rewritePvuvUrl(value: unknown, options: PvuvRewriteOptions): string | null {
  if (typeof value !== 'string' || value.length > MAX_URL_LENGTH) return null
  const text = value.trim()
  if (!text || text.startsWith('\\')) return null
  const relative = text.startsWith('/') && !text.startsWith('//')
  let url: URL
  let base: URL
  try {
    base = new URL(options.origin)
    url = new URL(text, base)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  const own =
    url.host === base.host ||
    (options.hosts ?? []).some((host) => host.toLowerCase() === url.hostname.toLowerCase())
  if (!own) return relative ? null : url.origin
  const kept = new URLSearchParams()
  for (const name of options.keptQueryParams ?? PVUV_KEPT_QUERY_PARAMS) {
    const param = url.searchParams.get(name)
    if (param && !looksLikeAddress(param)) kept.set(name, param.slice(0, MAX_PARAM_LENGTH))
  }
  const query = kept.toString()
  const path = `${rewritePvuvPath(url.pathname, options)}${query ? `?${query}` : ''}`
  return relative ? path : `${url.origin}${path}`
}

type Json = null | boolean | number | string | Json[] | { [key: string]: Json }

/** 遍历事件：地址字段改写，其他位置出现地址类值时抛出 DROP，整个请求丢弃 */
const DROP = Symbol('drop')

function walk(
  value: unknown,
  path: string,
  fields: ReadonlySet<string>,
  options: PvuvRewriteOptions,
  depth: number,
): Json | undefined {
  if (depth > MAX_DEPTH) throw DROP
  if (fields.has(path)) {
    if (value === undefined || value === null) return undefined
    return rewritePvuvUrl(value, options) ?? undefined
  }
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value
  if (typeof value === 'string') {
    if (looksLikeAddress(value)) throw DROP
    return value
  }
  if (Array.isArray(value))
    return value.map((item) => walk(item, `${path}[]`, fields, options, depth + 1) ?? null)
  if (typeof value === 'object') {
    const output: Record<string, Json> = {}
    for (const [key, item] of Object.entries(value)) {
      const next = walk(item, path ? `${path}.${key}` : key, fields, options, depth + 1)
      if (next !== undefined) output[key] = next
    }
    return output
  }
  // undefined 在 JSON 中不存在；函数、bigint 等不应出现
  if (value === undefined) return undefined
  throw DROP
}

function rewriteEvent(
  event: unknown,
  fields: ReadonlySet<string>,
  options: PvuvRewriteOptions,
): Json {
  if (typeof event !== 'object' || event === null || Array.isArray(event)) throw DROP
  const record = event as Record<string, unknown>
  if (typeof record.s !== 'string' || typeof record.e !== 'string') throw DROP
  return walk(record, '', fields, options, 0) as Json
}

/**
 * 改写一次上报（f.js 发送单个事件对象或事件数组的 JSON 字符串）。
 * 返回改写后的 JSON 字符串；正文不是字符串、解析不了、结构不符或出现未列出的地址类字段时返回 null（整条丢弃）。
 */
export function rewritePvuvReport(body: unknown, options: PvuvRewriteOptions): string | null {
  if (typeof body !== 'string') return null
  const fields = new Set(options.urlFields ?? PVUV_URL_FIELDS)
  try {
    const parsed: unknown = JSON.parse(body)
    if (Array.isArray(parsed)) {
      if (parsed.length === 0 || parsed.length > MAX_EVENTS) return null
      return JSON.stringify(parsed.map((event) => rewriteEvent(event, fields, options)))
    }
    return JSON.stringify(rewriteEvent(parsed, fields, options))
  } catch {
    return null
  }
}

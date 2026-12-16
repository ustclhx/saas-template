/**
 * pvuv 上报正文改写（纯函数，只导入无依赖的 pvuv-route.ts；源自 xuanxue-saas，模板 0.24.2 起加入路由段判定，与之不再逐字相同）。
 *
 * f.js 的每个事件都带完整的 `location.href`（`u`）、上一个完整地址（`r`）与首次来源（`ft.r`），没有脱敏钩子。
 * 传输闸（pvuv-transport.ts）在请求离开浏览器前调用 {@link rewritePvuvReport}。按字段分四类处理：
 * 1. 地址字段（{@link PVUV_URL_FIELDS}）：本站地址只留 origin + 脱敏路径 + 允许的查询参数（默认五个 utm_，
 *    另有 f.js 的蜜罐参数 `__pvhp=1`），丢 hash；外站地址只留 origin；无法安全改写时删除该字段。
 * 2. 表单标识 `p.form`：`form@<路径>` 的路径按地址路径脱敏（f.js 对无 id / name 的表单用当前路径命名）。
 * 3. 不该含地址的已知字段（{@link PVUV_SOFT_FIELDS}：错误消息、点击摘要、表单标识）：出现地址类值时只删该字段。
 * 4. 其余字段：出现地址类值时丢弃这一条事件；批量上报只丢不合规的事件，全部丢弃时整个请求返回 null。
 * 另外，事件当前地址 `u` 属于本站应用区（含语言前缀、编码与大小写变体）或无法解码时，整条事件丢弃。
 * 顶层字段名默认按 {@link PVUV_KNOWN_FIELDS} 白名单放行，不认识的顶层字段删除（f.js 变化由巡检脚本报警）。
 * 白名单只管顶层：`ft`、`x`、`wv` 等容器内部的子字段名不受约束，但其中的值仍按上面的地址规则处理。
 * 正文不是 JSON、不是事件对象或事件数组时返回 null。每次删除字段、丢弃事件都会调用 `onDrop`，供调用方计数。
 *
 * 不改写的内容：utm_* 与 f.js 的 `ft.s/m/c`（来自 utm）只要值本身不像地址、不像个人标识就原样保留，utm 值截到 100 字符。
 *
 * 可能含个人标识的值（含 @ 的邮箱与联邦社媒账号，任意编码与全角写法；多重编码未收敛；超长）一律不外发，
 * 统一由 looksLikePersonalId 判断：保留的查询参数整个删掉，路径段折叠为 `:token`（路径段连单独的 `@账号` 也折叠），
 * 首触字段 `ft.*` 只删该字段（首触存在 Cookie 里，丢整条事件会让这个访客之后的事件全部丢失），其他字段按地址规则处理。
 */

import {
  isPvuvAppAreaPath,
  PVUV_APP_AREA_PREFIXES,
  pvuvRoute,
  routeHasPrefix,
  routeSegment,
} from './pvuv-route.ts'

export { PVUV_APP_AREA_PREFIXES }

export type PvuvDropKind = 'field' | 'event'

export interface PvuvRewriteOptions {
  /** 当前访问地址的 origin（`location.origin`）；站内相对地址按它解析 */
  readonly origin: string
  /** 同属本站的其他主机（多站映射中的全部主机）：这些主机的地址同样保留脱敏路径，其余主机只留 origin */
  readonly hosts?: readonly string[]
  /**
   * 路径令牌折叠模式：按段匹配，字面段须相等（不区分大小写），`:token` / `:id` 段折叠为 `:token`，
   * 其他 `:名` 段照常脱敏后保留，模式之后的段一并丢弃；路径可带 {@link locales} 中的语言前缀。按含内部空段与去空段
   * 两种对齐都匹配，任一对齐里落在 `:token` / `:id` 的段都折叠。默认 {@link PVUV_TOKEN_PATHS}。
   */
  readonly tokenPaths?: readonly string[]
  /**
   * 查询参数允许列表：`name` 保留该参数（值像地址时删除），`name=value` 只在值完全相同时保留。
   * 默认 {@link PVUV_KEPT_QUERY_PARAMS}。
   */
  readonly keptQueryParams?: readonly string[]
  /** 已配置的语言（`zh-Hant` 等，按小写与路径首段比较）；用于令牌路径的语言前缀 */
  readonly locales?: readonly string[]
  /** 要改写的地址字段（`u`、`ft.r`、`p.href` 这类点路径），默认 {@link PVUV_URL_FIELDS} */
  readonly urlFields?: readonly string[]
  /** 出现地址类值时只删该字段的已知字段（点路径，含其下的嵌套），默认 {@link PVUV_SOFT_FIELDS} */
  readonly softFields?: readonly string[]
  /** 顶层字段名白名单，默认 {@link PVUV_KNOWN_FIELDS}；传 false 关闭（不认识的字段按第 4 类处理） */
  readonly knownFields?: readonly string[] | false
  /** 应用区路径前缀：只保留前缀本身，默认 {@link PVUV_APP_AREA_PREFIXES} */
  readonly appAreaPrefixes?: readonly string[]
  /** 删除字段或丢弃事件时调用（`path` 为字段点路径或事件序号），用于本地计数；不影响结果 */
  readonly onDrop?: (kind: PvuvDropKind, path: string) => void
}

export const PVUV_KEPT_QUERY_PARAMS = [
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  // f.js 在每页插入指向 `?__pvhp=1` 的隐藏链接识别爬虫，保留它 pvuv 才能剔除这部分流量
  '__pvhp=1',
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

/** 不该含地址的已知字段：错误消息、点击摘要（标签加链接文字）、表单标识 */
export const PVUV_SOFT_FIELDS = ['p.err', 'p.ck', 'p.form'] as const

/** f.js 2026-12 事件（`w()` 与 `Ge()`）的顶层字段 */
export const PVUV_KNOWN_FIELDS = [
  's',
  'e',
  'u',
  'r',
  'vid',
  'uid',
  'sid',
  'sw',
  'sh',
  'lang',
  'hi',
  'hp',
  'x',
  'ft',
  'ts',
  'cl',
  'p',
  'd',
  'sd',
  'er',
  'rg',
  'dc',
  'wv',
] as const

/** 额外的令牌折叠模式（见 {@link PvuvRewriteOptions.tokenPaths}）；分享页的折叠由 {@link PVUV_COLLAPSE_ROUTES} 内置处理，所以默认为空 */
export const PVUV_TOKEN_PATHS: readonly string[] = []
/** 路由名之后的全部路径都可能是令牌（分享页 /s/…、分享卡片图片 /share-card/…）：只留路由名，其后折叠为单个 :token，不依赖类型与令牌的位置 */
const PVUV_COLLAPSE_ROUTES = ['s', 'share-card']

const MAX_URL_LENGTH = 2048
const MAX_PARAM_LENGTH = 100
const MAX_EVENTS = 100
const MAX_DEPTH = 6
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const JWT = /^[\w-]{4,}\.[\w-]{4,}\.[\w-]+$/
const ADDRESS_SCHEME = /^(?:https?|wss?|data|blob|javascript|file|mailto|about):/i
/** 不带协议的「主机/路径」：`example.com/x`、`a.b.co/…` */
/** 只是一个主机名（可带端口），没有路径、查询串、hash 与协议 */
const BARE_HOSTNAME = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.?(?::\d+)?$/i
const BARE_HOST_PATH = /(?:^|[\s"'(<@\\])[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}(?::\d+)?[/\\]/i
const MAX_DECODE_ROUNDS = 5
/** 超过这个长度的值不解码、不匹配，直接按可疑处理（保证线性耗时） */
const MAX_CHECKED_LENGTH = 2048
/** NFKC 之后仍可能留下的 @ 变体（＠ U+FF20、﹫ U+FE6B 在 NFKC 下已归一，这里兜底） */
const AT_VARIANTS = /[\uFF20\uFE6B]/g
/** 单独的社媒账号 `@handle`：只有一个 @ 且在开头，其后没有点号类字符（. 。 ． ｡） */
const LONE_HANDLE = /^@[^@.\u3002\uFF0E\uFF61]*$/u

/** NFKC 规范化（全角 `／？＝` 变回 ASCII）并去掉零宽与控制字符 */
function normalize(text: string): string {
  let output = ''
  for (const char of text.normalize('NFKC')) {
    const code = char.codePointAt(0) ?? 0
    const invisible =
      code <= 0x1f ||
      code === 0x7f ||
      (code >= 0x200b && code <= 0x200f) ||
      (code >= 0x2028 && code <= 0x202e) ||
      code === 0x2060 ||
      code === 0xfeff
    if (!invisible) output += char
  }
  return output
}

/**
 * 解开一段连续的 `%XX`。整段不是合法 UTF-8 时逐字节向后找最短的合法序列（最多 4 字节）解开，
 * 解不开的字节原样保留：畸形字节不会连累旁边的有效编码（`%40%E0` 仍解出 `@`）。
 */
function decodeRun(run: string): string {
  try {
    return decodeURIComponent(run)
  } catch {
    const bytes = run.match(/%[0-9a-f]{2}/gi) ?? []
    let output = ''
    for (let index = 0; index < bytes.length; ) {
      let decoded: string | null = null
      let size = 1
      for (; size <= 4 && index + size <= bytes.length; size++) {
        try {
          decoded = decodeURIComponent(bytes.slice(index, index + size).join(''))
          break
        } catch {}
      }
      if (decoded === null) {
        output += bytes[index]
        index += 1
      } else {
        output += decoded
        index += size
      }
    }
    return output
  }
}

/** 解开一轮百分号编码 */
function decodeOnce(text: string): string {
  return text.replace(/(?:%[0-9a-f]{2})+/gi, decodeRun)
}

/**
 * 可能含个人标识（邮箱、联邦社媒账号等）的值，宁可多删。路径段、保留的查询参数与首触字段 `ft.*` 共用这一个入口：
 * 1. 超过 {@link MAX_CHECKED_LENGTH} 字符：直接算可疑，不解码也不匹配；
 * 2. 反复解开百分号编码直到不再变化；{@link MAX_DECODE_ROUNDS} 轮后仍能再解（多重编码未收敛）算可疑；
 * 3. NFKC 规范化并把 @ 的变体归一后，只要含 `@` 就算，唯一例外是整个值是单独的 `@handle`。
 */
export function looksLikePersonalId(value: unknown): boolean {
  return personalId(value, true)
}

/**
 * 同一判断；`allowLoneHandle` 为 false 时单独的 `@handle` 也算（路径段用：`/u/@sample` 里的账号同样不外发）。
 */
function personalId(value: unknown, allowLoneHandle: boolean): boolean {
  if (typeof value !== 'string') return false
  if (value.length > MAX_CHECKED_LENGTH) return true
  let text = value
  for (let round = 0; round < MAX_DECODE_ROUNDS; round++) {
    const decoded = decodeOnce(text)
    if (decoded === text) break
    text = decoded
  }
  if (decodeOnce(text) !== text) return true
  // 只做 NFKC 与 @ 变体归一，不 trim、不去零宽字符：例外只给本身就以 @ 开头的整个值（「 @foo」「\u200b@foo」不算）
  const canonical = text.normalize('NFKC').replace(AT_VARIANTS, '@')
  return canonical.includes('@') && !(allowLoneHandle && LONE_HANDLE.test(canonical))
}

/**
 * 像地址的值（NFKC 规范化后判断）：
 * - 带常见协议，或以 `//`、`/`、`\` 开头（路径即使没有查询串也算，分享页的令牌在路径里）；
 * - 任意位置含 `://`、`/…?…=`、`?键=` / `#键=`（只有查询串或 hash 的形态）、`?/`、`#/`、
 *   百分号编码的 `/`、`?`、`\`（`%2F`、`%3F`、`%5C`）；
 *   单独的 `#id`（f.js 的元素与表单标识）不算；
 * - 含不带协议的「主机/路径」，或含 `hosts` 中的任一主机名（值只是一个主机名时除外：来源站点照常保留）；
 * - 可能含个人标识（{@link looksLikePersonalId}：含 @、多重编码未收敛或超长）。
 */
export function looksLikeAddress(value: unknown, hosts: readonly string[] = []): boolean {
  if (typeof value !== 'string') return false
  const text = normalize(value).trim()
  if (!text) return false
  const lower = text.toLowerCase()
  return (
    // 用原值判断：上面去掉的前导空格与零宽字符不能让值变成单独的 @handle
    looksLikePersonalId(value) ||
    ADDRESS_SCHEME.test(text) ||
    /^[/\\]/.test(text) ||
    /[?#]\//.test(text) ||
    text.includes('://') ||
    /\/[^\s?]*\?[^\s]*=/.test(text) ||
    /[?#][^=\s]+=/.test(text) ||
    /%2f|%3f|%5c/i.test(text) ||
    BARE_HOST_PATH.test(text) ||
    // 只是一个主机名（来源站点，如首触来源 `ganjiday.com`）不算地址；带路径、参数或协议的已由上面的规则判断
    (!BARE_HOSTNAME.test(text) && hosts.some((host) => host && lower.includes(host.toLowerCase())))
  )
}

/**
 * 单段：UUID、JWT 形态、可能含个人标识（含 @ 即算，单独的 `@账号`、`%40账号` 也折叠）、长串不透明标识（只含字母数字下划线、≥ 20 字符、字母数字混合）折叠；
 * 百分号编码的内容段（`/八字排盤` → `%E5%85%AB…`）保留。
 */
function maskSegment(segment: string): string {
  if (UUID.test(segment) || JWT.test(segment) || personalId(segment, false)) return ':token'
  if (
    segment.length >= 20 &&
    /^[A-Za-z0-9_]+$/.test(segment) &&
    /\d/.test(segment) &&
    /[a-z]/i.test(segment)
  )
    return ':token'
  return segment
}

/** 路径脱敏（只处理 pathname，不含查询串与 hash；路由段按解码后小写、去空段的视图匹配，普通路径保留原始形式） */
export function rewritePvuvPath(
  pathname: string,
  options: Pick<PvuvRewriteOptions, 'tokenPaths' | 'locales' | 'appAreaPrefixes'> = {},
): string {
  const path = pathname.startsWith('/') ? pathname : `/${pathname}`
  const route = pvuvRoute(path, options.locales)
  // 无法解码的段不可能是路由名，也无法判断内容：路由匹配时不匹配，输出时折叠该段
  const mask = (segment: string) =>
    routeSegment(segment) === null ? ':token' : maskSegment(segment)
  for (const prefix of options.appAreaPrefixes ?? PVUV_APP_AREA_PREFIXES)
    if (routeHasPrefix(route, prefix)) return prefix
  // 分享类路由：前缀之后（含缺类型、多余段）一律折叠为单个 :token
  for (const skip of new Set([0, route.localeLength])) {
    const key = route.keys[skip]
    if (key && PVUV_COLLAPSE_ROUTES.includes(key)) {
      const head = route.raw.slice(0, skip + 1).join('/')
      return route.raw.length > skip + 1 ? `/${head}/:token` : `/${head}`
    }
  }
  // 令牌模式：去掉语言前缀与路由头部多余的斜杠，内部空段保留；按含空段的原始位置（`/invite//令牌` 的空段占 :mode）
  // 与去空段后的位置两种对齐都匹配，原路径与跳过语言前缀都试。任一匹配里落在 :token / :id 的段一律折叠（取并集），
  // 只用其中一种会把另一种认出的令牌当成普通参数发出去
  const segments = path.split('/').slice(1)
  const keys = segments.map(routeSegment)
  const nextFilled = (from: number) => {
    let index = from
    while (index < segments.length && !segments[index]) index += 1
    return index
  }
  const first = nextFilled(0)
  const tokens = new Set<number>()
  let end = -1
  for (const start of new Set([first, route.localeLength ? nextFilled(first + 1) : first])) {
    const inner = segments.map((_, index) => index).slice(start)
    for (const positions of [inner, inner.filter((index) => segments[index])]) {
      for (const pattern of options.tokenPaths ?? PVUV_TOKEN_PATHS) {
        const parts = pattern.split('/').slice(1)
        if (positions.length < parts.length) continue
        // 模式的固定段与路径段同一规范化（解码、小写）后再比较：已编码的模式（`/project%20share/:token`）照样匹配
        const matched = parts.every((part, index) => {
          if (part.startsWith(':')) return true
          const key = routeSegment(part)
          return key !== null && key === keys[positions[index] ?? -1]
        })
        if (!matched) continue
        parts.forEach((part, index) => {
          if (part === ':token' || part === ':id') tokens.add(positions[index] ?? -1)
        })
        end = Math.max(end, positions[parts.length - 1] ?? -1)
      }
    }
  }
  // 匹配到的最远一段之后的内容丢弃（与旧版一致）
  if (end >= 0)
    return `/${segments
      .slice(0, end + 1)
      .map((segment, index) => (tokens.has(index) ? ':token' : mask(segment)))
      .join('/')}`
  return path
    .split('/')
    .map((segment, index) => (index === 0 ? segment : mask(segment)))
    .join('/')
}

function keptQuery(params: URLSearchParams, options: PvuvRewriteOptions): string {
  const kept = new URLSearchParams()
  const hosts = ownHosts(options)
  for (const rule of options.keptQueryParams ?? PVUV_KEPT_QUERY_PARAMS) {
    const [name = '', required] = rule.split('=', 2)
    const value = params.get(name)
    if (!value) continue
    if (required !== undefined) {
      if (value === required) kept.set(name, value)
    } else if (!looksLikeAddress(value, hosts)) kept.set(name, value.slice(0, MAX_PARAM_LENGTH))
  }
  const text = kept.toString()
  return text ? `?${text}` : ''
}

function ownHosts(options: PvuvRewriteOptions): string[] {
  let originHost = ''
  try {
    originHost = new URL(options.origin).hostname
  } catch {}
  return [originHost, ...(options.hosts ?? [])].filter(Boolean)
}

function isOwnUrl(url: URL, base: URL, options: PvuvRewriteOptions): boolean {
  return (
    url.host === base.host ||
    (options.hosts ?? []).some((host) => host.toLowerCase() === url.hostname.toLowerCase())
  )
}

/**
 * 事件当前地址 `u` 是本站应用区或无法解码的路径（与浏览器门禁 pvuv-url.ts 同一判定）。
 * f.js 已加载后客户端跳进 `/zh/app/…`、`/%61pp/…`、`/APP/…` 这类地址时，data-exclude（区分大小写、不解码）拦不住，
 * 这里丢弃整条事件；其他事件里作为来源 `r` 出现的这类地址照常按路径规则脱敏后保留。
 */
function isAppAreaEvent(value: unknown, options: PvuvRewriteOptions): boolean {
  if (typeof value !== 'string') return false
  try {
    const base = new URL(options.origin)
    const url = new URL(normalize(value).trim(), base)
    return (
      isOwnUrl(url, base, options) &&
      isPvuvAppAreaPath(
        url.pathname,
        options.locales,
        options.appAreaPrefixes ?? PVUV_APP_AREA_PREFIXES,
      )
    )
  } catch {
    return false
  }
}

/**
 * 改写一个地址：绝对地址只接受 http / https；本站主机留 origin + 脱敏路径 + 允许的查询参数，外站只留 origin；
 * 以 `/` 开头的站内路径结果仍是路径形式；hash 一律丢掉。无法安全改写时返回 null（调用方删除该字段）。
 */
export function rewritePvuvUrl(value: unknown, options: PvuvRewriteOptions): string | null {
  if (typeof value !== 'string' || value.length > MAX_URL_LENGTH) return null
  const text = normalize(value).trim()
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
  if (!isOwnUrl(url, base, options)) return relative ? null : url.origin
  const path = `${rewritePvuvPath(url.pathname, options)}${keptQuery(url.searchParams, options)}`
  return relative ? path : `${url.origin}${path}`
}

/** `form@<路径>` 的路径脱敏；`#id`、`form[name]` 等其他写法按普通值处理 */
function rewriteFormName(value: string, options: PvuvRewriteOptions): string | null {
  const text = normalize(value).trim()
  if (!text.startsWith('form@')) return null
  const path = text.slice('form@'.length).split(/[?#]/)[0] ?? ''
  if (!path.startsWith('/')) return null
  return `form@${rewritePvuvPath(path, options)}`
}

type Json = null | boolean | number | string | Json[] | { [key: string]: Json }

/** 第 4 类字段出现地址类值：丢弃整条事件 */
const DROP_EVENT = Symbol('drop-event')
/** 软字段出现地址类值：删除最外层的软字段 */
const DROP_FIELD = Symbol('drop-field')

interface Context {
  readonly options: PvuvRewriteOptions
  readonly urlFields: ReadonlySet<string>
  readonly softFields: ReadonlySet<string>
  readonly hosts: readonly string[]
}

function walk(
  value: unknown,
  path: string,
  soft: boolean,
  ctx: Context,
  depth: number,
): Json | undefined {
  if (depth > MAX_DEPTH) throw soft ? DROP_FIELD : DROP_EVENT
  if (ctx.urlFields.has(path)) {
    if (value === undefined || value === null) return undefined
    const rewritten = rewritePvuvUrl(value, ctx.options)
    if (rewritten === null) ctx.options.onDrop?.('field', path)
    return rewritten ?? undefined
  }
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value
  if (typeof value === 'string') {
    // 首触字段可能含个人标识：只删该字段，事件保留
    if (path.startsWith('ft.') && looksLikePersonalId(value)) {
      ctx.options.onDrop?.('field', path)
      return undefined
    }
    if (path === 'p.form') {
      const form = rewriteFormName(value, ctx.options)
      if (form !== null) return form
    }
    if (looksLikeAddress(value, ctx.hosts)) throw soft ? DROP_FIELD : DROP_EVENT
    return value
  }
  if (Array.isArray(value))
    return value.map((item) => walk(item, `${path}[]`, soft, ctx, depth + 1) ?? null)
  if (typeof value === 'object') {
    const output: Record<string, Json> = {}
    for (const [key, item] of Object.entries(value)) {
      const next = path ? `${path}.${key}` : key
      const isSoft = soft || ctx.softFields.has(next)
      let result: Json | undefined
      try {
        result = walk(item, next, isSoft, ctx, depth + 1)
      } catch (error) {
        // 最外层的软字段整体删除；内层的软值把删除传给它
        if (error === DROP_FIELD && ctx.softFields.has(next) && !soft) {
          ctx.options.onDrop?.('field', next)
          continue
        }
        throw error
      }
      if (result !== undefined) output[key] = result
    }
    return output
  }
  if (value === undefined) return undefined
  throw soft ? DROP_FIELD : DROP_EVENT
}

function rewriteEvent(event: unknown, index: number, ctx: Context): Json | undefined {
  try {
    if (typeof event !== 'object' || event === null || Array.isArray(event)) throw DROP_EVENT
    const record = event as Record<string, unknown>
    if (typeof record.s !== 'string' || typeof record.e !== 'string') throw DROP_EVENT
    if (isAppAreaEvent(record.u, ctx.options)) throw DROP_EVENT
    const known =
      ctx.options.knownFields === false
        ? null
        : new Set(ctx.options.knownFields ?? PVUV_KNOWN_FIELDS)
    const input: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(record)) {
      if (known && !known.has(key)) {
        ctx.options.onDrop?.('field', key)
        continue
      }
      input[key] = value
    }
    return walk(input, '', false, ctx, 0) as Json
  } catch {
    ctx.options.onDrop?.('event', String(index))
    return undefined
  }
}

/**
 * 改写一次上报（f.js 发送单个事件对象或事件数组的 JSON 字符串）。
 * 返回改写后的 JSON 字符串；正文不是字符串、解析不了、结构不符，或其中的事件全部被丢弃时返回 null（整个请求丢弃）。
 */
export function rewritePvuvReport(body: unknown, options: PvuvRewriteOptions): string | null {
  if (typeof body !== 'string') return null
  const ctx: Context = {
    options,
    urlFields: new Set(options.urlFields ?? PVUV_URL_FIELDS),
    softFields: new Set(options.softFields ?? PVUV_SOFT_FIELDS),
    hosts: ownHosts(options),
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return null
  }
  if (Array.isArray(parsed)) {
    if (parsed.length === 0 || parsed.length > MAX_EVENTS) return null
    const events = parsed
      .map((event, index) => rewriteEvent(event, index, ctx))
      .filter((event): event is Json => event !== undefined)
    return events.length ? JSON.stringify(events) : null
  }
  const event = rewriteEvent(parsed, 0, ctx)
  return event === undefined ? null : JSON.stringify(event)
}

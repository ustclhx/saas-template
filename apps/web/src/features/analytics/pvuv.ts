import { PVUV_API_ORIGIN, PVUV_SCRIPT_URL, resolvePlausibleSite } from '@saas/config'
import { APP_AREA_PREFIXES, isAppAreaPath } from '../i18n/app-area.ts'

/**
 * 可选的 pvuv.ai 页面统计（add-growth-autoprovision 决策 7，规则移植自 xuanxue 的项目自有实现）。
 * 头部只输出不执行的内联 JSON，浏览器在 DNT / GPC 检查之后按 location.hostname 选出 site 再插入一次 f.js；
 * 预渲染 HTML 被所有访问域名共用，单站与多站使用同一种输出。发布门禁 check-site-isolation 按同一个 id 校验。
 */
export const PVUV_CONFIG_ID = 'saas-pvuv'
const PVUV_SCRIPT_ID = 'saas-pvuv-script'

/**
 * f.js 默认监听 pushState：从公开页客户端跳进应用区后仍在运行，用 data-exclude（逗号分隔、`*` 通配、整段路径匹配）
 * 让应用区、后台与接口路径不上报页面浏览。前缀与 `/前缀/*` 分开写，避免 `/app*` 误伤 `/apple` 这类公开路径。
 */
export const PVUV_EXCLUDE = APP_AREA_PREFIXES.flatMap((prefix) => [prefix, `${prefix}/*`]).join(',')

export interface PvuvHeadConfig {
  readonly sites: Readonly<Record<string, string>>
  /** 未登记访问域名的兜底 site，空串表示不统计 */
  readonly fallback: string
  readonly scriptUrl: string
  readonly api: string
  readonly exclude: string
}

/** 未配置或应用区路径时不输出任何内容，页面与未引入 pvuv 时逐字节相同。转义 `<` 防止内容提前结束 script。 */
export function pvuvHeadScript(
  pathname: string,
  pvuv: { fallback: string; sites: Readonly<Record<string, string>> } | null | undefined,
) {
  if (!pvuv || isAppAreaPath(pathname)) return []
  const config: PvuvHeadConfig = {
    sites: pvuv.sites,
    fallback: pvuv.fallback,
    scriptUrl: PVUV_SCRIPT_URL,
    api: PVUV_API_ORIGIN,
    exclude: PVUV_EXCLUDE,
  }
  return [
    {
      type: 'application/json',
      id: PVUV_CONFIG_ID,
      children: JSON.stringify(config).replaceAll('<', '\\u003c'),
    },
  ]
}

/** 读取头部配置；没有或内容异常时返回 null（不插入脚本、不转发事件）。 */
function headConfig(): PvuvHeadConfig | null {
  const text = document.getElementById(PVUV_CONFIG_ID)?.textContent
  if (!text) return null
  try {
    const value = JSON.parse(text) as Partial<PvuvHeadConfig>
    if (
      !value.sites ||
      typeof value.sites !== 'object' ||
      typeof value.fallback !== 'string' ||
      typeof value.scriptUrl !== 'string' ||
      typeof value.api !== 'string' ||
      typeof value.exclude !== 'string'
    )
      return null
    return value as PvuvHeadConfig
  } catch {
    return null
  }
}

/** 当前访问域名对应的 site；未登记且没有兜底时为空串。 */
function currentSite(config: PvuvHeadConfig): string {
  return resolvePlausibleSite(config.sites, config.fallback, window.location.hostname)
}

/**
 * 插入一次 f.js（调用方已完成 DNT / GPC 与 features.analytics 检查）。只在公开页面、解析到 site 时插入；
 * 按 id 去重，水合与导航不会重复加载。f.js 经 currentScript 读取 data-* 属性。
 */
export function loadPvuv(pathname: string) {
  if (isAppAreaPath(pathname) || document.getElementById(PVUV_SCRIPT_ID)) return
  const config = headConfig()
  const site = config ? currentSite(config) : ''
  if (!config || !site) return
  const script = document.createElement('script')
  script.id = PVUV_SCRIPT_ID
  script.defer = true
  script.src = config.scriptUrl
  script.setAttribute('data-site', site)
  script.setAttribute('data-api', config.api)
  script.setAttribute('data-exclude', config.exclude)
  document.head.appendChild(script)
}

type PvuvQueue = ((...args: unknown[]) => void) & { q?: unknown[][] }

const MAX_QUEUED = 100
/** f.js 自行产生或保留的事件名，自定义事件使用时会被忽略 */
const RESERVED = new Set(['pageview', 'page_view', 'page_leave', 'outbound_click', 'identify'])

/**
 * 把客户端产品事件同步给 pvuv（由 track.ts 在 DNT / GPC 与提供方门禁之后调用）。f.js 对自定义事件不检查 data-exclude，
 * 这里必须自己挡住应用区。脚本加载前进入 window.pvuv.q，f.js 加载后按序回放；队列限长 100，
 * 页面未加载 f.js 时多余事件丢弃。从不调用 identify，不向第三方发送用户标识。
 */
export function sendPvuvEvent(name: string, props: Readonly<Record<string, string>>) {
  if (RESERVED.has(name) || isAppAreaPath(window.location.pathname)) return
  const config = headConfig()
  if (!config || !currentSite(config)) return
  loadPvuv(window.location.pathname)
  const target = window as Window & { pvuv?: PvuvQueue }
  const pvuv: PvuvQueue =
    target.pvuv ??
    Object.assign(
      (...args: unknown[]) => {
        pvuv.q = pvuv.q ?? []
        if (pvuv.q.length < MAX_QUEUED) pvuv.q.push(args)
      },
      { q: [] as unknown[][] },
    )
  target.pvuv = pvuv
  pvuv('event', name.slice(0, 64), { ...props })
}

import { PVUV_API_ORIGIN, PVUV_SCRIPT_URL, resolvePlausibleSite } from '@saas/config'
import { templateConfig } from '../../server/template-config.ts'
import { APP_AREA_PREFIXES } from '../i18n/app-area.ts'
import {
  PVUV_KEPT_QUERY_PARAMS,
  PVUV_TOKEN_PATHS,
  PVUV_URL_FIELDS,
  rewritePvuvReport,
} from './pvuv-rewrite.ts'
import {
  installPvuvTransportGuard,
  pvuvTransportGuardActive,
  recordPvuvDrop,
} from './pvuv-transport.ts'
import { pvuvExclude, pvuvPathAllowed } from './pvuv-url.ts'

/**
 * 可选的 pvuv.ai 页面统计（add-growth-autoprovision 决策 7，事件规则移植自 xuanxue 的项目自有实现）。
 * 头部只输出不执行的内联 JSON，浏览器在 DNT / GPC 检查之后按 location.hostname 选出 site 再插入一次 f.js；
 * 预渲染 HTML 被所有访问域名共用，单站与多站使用同一种输出。发布门禁 check-site-isolation 按同一个 id 校验。
 *
 * 敏感地址：f.js 每个事件都带完整的当前地址与上一个地址。主防线是插入 f.js 之前安装的上报改写闸（pvuv-transport.ts），
 * 第二层是敏感页（pvuv-url.ts）不输出 #saas-pvuv、不插入 f.js，并加入 data-exclude。
 */
export const PVUV_CONFIG_ID = 'saas-pvuv'
const PVUV_SCRIPT_ID = 'saas-pvuv-script'

const locales = (): readonly string[] => templateConfig.i18n.locales

export const PVUV_EXCLUDE = pvuvExclude(templateConfig.i18n.locales)

export interface PvuvHeadConfig {
  readonly sites: Readonly<Record<string, string>>
  /** 未登记访问域名的兜底 site，空串表示不统计 */
  readonly fallback: string
  readonly scriptUrl: string
  readonly api: string
  readonly exclude: string
}

/**
 * 未配置、应用区或敏感路由时不输出任何内容；未配置时页面与未引入 pvuv 时逐字节相同。
 * 转义 `<` 防止内容提前结束 script。
 */
export function pvuvHeadScript(
  pathname: string,
  pvuv: { fallback: string; sites: Readonly<Record<string, string>> } | null | undefined,
) {
  if (!pvuv || !pvuvPathAllowed(pathname, locales())) return []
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
 * 上报正文改写（pvuv-rewrite.ts，与 xuanxue-saas 共用的纯函数）绑定本站配置：
 * 当前 origin 与 PVUV_SITES 映射的全部主机（含 www. 形式）算本站，本站地址只留脱敏路径与 utm_*；
 * 分享页 /s/:type/:token 折叠令牌；语言前缀按模板配置；应用区只留前缀。查询参数保留 utm_* 与 pvuv 的蜜罐 __pvhp=1；
 * 字段白名单与软字段用默认值。改写时丢弃的事件与字段计入 window.__pvuvDropped（e2e 断言正常场景为 0）。
 */
export function pvuvRewrite(body: string, config: PvuvHeadConfig): string | null {
  const hosts = Object.keys(config.sites).flatMap((host) => [host, `www.${host}`])
  return rewritePvuvReport(body, {
    origin: window.location.origin,
    hosts,
    tokenPaths: PVUV_TOKEN_PATHS,
    keptQueryParams: PVUV_KEPT_QUERY_PARAMS,
    locales: locales(),
    urlFields: PVUV_URL_FIELDS,
    appAreaPrefixes: APP_AREA_PREFIXES,
    onDrop: (kind) => recordPvuvDrop(kind === 'event' ? 'events' : 'fields'),
  })
}

/**
 * 插入一次 f.js（调用方已完成 DNT / GPC 与 features.analytics 检查）。只在公开、非敏感页面、解析到 site 时插入；
 * 插入前安装上报改写闸。按 id 去重，水合与导航不会重复加载。f.js 经 currentScript 读取 data-* 属性。
 */
export function loadPvuv(pathname: string) {
  if (!pvuvPathAllowed(pathname, locales()) || document.getElementById(PVUV_SCRIPT_ID)) return
  const config = headConfig()
  const site = config ? currentSite(config) : ''
  if (!config || !site) return
  // 安装中途可能抛错（navigator 被冻结等），或装完后 fetch / sendBeacon 不是包装函数：都不插入 f.js，
  // 半装状态下加载会失败开放；下次路由变化时重试（安装会补装剩余部分）
  try {
    installPvuvTransportGuard(config.api, (body) => pvuvRewrite(body, config))
  } catch {
    return
  }
  if (!pvuvTransportGuardActive()) return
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
 * 这里自己挡住：只在本文档已插入 f.js、当前页面不是应用区或敏感页时转发；事件里的地址字段由改写闸处理。
 * 脚本加载前进入 window.pvuv.q，f.js 加载后按序回放；队列限长 100。从不调用 identify，不向第三方发送用户标识。
 */
export function sendPvuvEvent(name: string, props: Readonly<Record<string, string>>) {
  if (RESERVED.has(name) || !document.getElementById(PVUV_SCRIPT_ID)) return
  if (!pvuvPathAllowed(window.location.pathname, locales())) return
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

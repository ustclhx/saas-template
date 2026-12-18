import { PVUV_API_ORIGIN, PVUV_SCRIPT_URL, resolvePlausibleSite } from '@saas/config'
import { templateConfig } from '../../server/template-config.ts'
import { NOT_FOUND_PATH } from '../i18n/app-area.ts'
import { pvuvExclude, pvuvPathAllowed } from './pvuv-url.ts'

/**
 * 可选的 pvuv.ai 页面统计（add-growth-autoprovision 决策 7，事件规则移植自 xuanxue 的项目自有实现）。
 * 头部只输出不执行的内联 JSON，浏览器在 DNT / GPC 检查之后按 location.hostname 选出 site，等到空闲再加载；
 * 预渲染 HTML 被所有访问域名共用，单站与多站使用同一种输出。发布门禁 check-site-isolation 按同一个 id 校验。
 *
 * 敏感地址：f.js 每个事件都带完整的当前地址与上一个地址。主防线是插入 f.js 之前安装的上报改写闸（pvuv-transport.ts），
 * 第二层是敏感页（pvuv-url.ts）不输出 #saas-pvuv、不插入 f.js，并加入 data-exclude。
 * 传输闸与改写规则在加载分包 pvuv-loader.ts 中，经 import() 按需加载，本模块不静态导入它们（未配置时不进水合包）。
 */
export const PVUV_CONFIG_ID = 'saas-pvuv'
export const PVUV_SCRIPT_ID = 'saas-pvuv-script'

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
 * 守卫改写到 {@link NOT_FOUND_PATH} 的 404（`/zh/app/…`、非管理员访问的 `/admin/…`）原地址是应用区，同样不输出。
 * 转义 `<` 防止内容提前结束 script。
 */
export function pvuvHeadScript(
  pathname: string,
  pvuv: { fallback: string; sites: Readonly<Record<string, string>> } | null | undefined,
) {
  if (!pvuv || pathname === NOT_FOUND_PATH || !pvuvPathAllowed(pathname, locales())) return []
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

type PvuvQueue = ((...args: unknown[]) => void) & { q?: unknown[][] }
/** 本模块创建的排队函数（f.js 加载后会替换 window.pvuv）；加载失败时据此只清理自己的队列 */
let queueStub: PvuvQueue | null = null

type PvuvLoader = typeof import('./pvuv-loader.ts')
const importPvuvLoader = (): Promise<PvuvLoader> => import('./pvuv-loader.ts')

const PVUV_IDLE_TIMEOUT_MS = 4000
const PVUV_AFTER_LOAD_DELAY_MS = 1500

/**
 * 分包的下载和执行也会与首屏水合、首次交互争抢主线程。没有空闲回调（Safari）时，等页面加载完成再过 1.5 秒；
 * 慢资源会推迟 `load`，所以从调度开始另计 4 秒上限（与空闲回调的 timeout 一致），两者先到者为准。
 */
function waitForIdle(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof window.requestIdleCallback === 'function') {
      window.requestIdleCallback(() => resolve(), { timeout: PVUV_IDLE_TIMEOUT_MS })
      return
    }
    let afterLoad: ReturnType<typeof setTimeout> | undefined
    const done = () => {
      clearTimeout(afterLoad)
      clearTimeout(cap)
      window.removeEventListener('load', delay)
      resolve()
    }
    const delay = () => {
      afterLoad = setTimeout(done, PVUV_AFTER_LOAD_DELAY_MS)
    }
    const cap = setTimeout(done, PVUV_IDLE_TIMEOUT_MS)
    if (document.readyState === 'complete') delay()
    else window.addEventListener('load', delay, { once: true })
  })
}

/** 等待空闲和加载分包共用一次初始化，期间导航不重复调度，完成后靠 f.js 的 id 去重。 */
let pending: Promise<boolean> | null = null

/**
 * 插入一次 f.js（调用方已完成 DNT / GPC 与 features.analytics 检查），返回是否插入。只在公开、非敏感页面、解析到 site 时
 * 才 import() 加载分包，由分包安装上报改写闸后插入。按 id 去重，水合与导航不会重复加载。
 * 失败关闭：分包加载失败（网络抖动、发版后旧分包失效）、安装抛错、装完后 fetch / sendBeacon 不是包装函数，
 * 以及等待空闲或加载期间客户端跳进了应用区 / 敏感页，都不插入 f.js（sendPvuvEvent 也就不转发）；下次路由变化时重试（安装会补装剩余部分）。
 * 站点配置以调度时读到的为准。等待空闲和下载分包期间都可能发生导航，两次都要重新检查路径。
 * `load` 仅供测试注入加载失败。
 */
export function loadPvuv(
  pathname: string,
  load: () => Promise<PvuvLoader> = importPvuvLoader,
): Promise<boolean> {
  if (pending) return pending.then(() => false)
  if (!pvuvPathAllowed(pathname, locales()) || document.getElementById(PVUV_SCRIPT_ID))
    return Promise.resolve(false)
  const config = headConfig()
  const site = config ? currentSite(config) : ''
  if (!config || !site) return Promise.resolve(false)
  const allowed = () => pvuvPathAllowed(window.location.pathname, locales())
  pending = waitForIdle()
    .then(async () => {
      if (!allowed()) return false
      const { insertPvuvScript } = await load()
      return allowed() && insertPvuvScript(config, site, PVUV_SCRIPT_ID)
    })
    .catch(() => false)
    .finally(() => {
      pending = null
      // 没有插入 f.js：加载期间排队的事件不会被消费，连同队列一起丢掉（失败关闭）
      const target = window as Window & { pvuv?: PvuvQueue }
      if (!document.getElementById(PVUV_SCRIPT_ID) && target.pvuv === queueStub) {
        delete target.pvuv
        queueStub = null
      }
    })
  return pending
}

const MAX_QUEUED = 100
/** f.js 自行产生或保留的事件名，自定义事件使用时会被忽略 */
const RESERVED = new Set(['pageview', 'page_view', 'page_leave', 'outbound_click', 'identify'])

/**
 * 把客户端产品事件同步给 pvuv（由 track.ts 在 DNT / GPC 与提供方门禁之后调用）。f.js 对自定义事件不检查 data-exclude，
 * 这里自己挡住：只在本文档已调度初始化或已插入 f.js、当前页面不是应用区或敏感页时转发；事件里的地址字段由改写闸处理。
 * 脚本加载前进入 window.pvuv.q，f.js 加载后按序回放；队列限长 100；分包加载失败、没有插入 f.js 时队列整个丢掉。
 * 从不调用 identify，不向第三方发送用户标识。
 */
export function sendPvuvEvent(name: string, props: Readonly<Record<string, string>>) {
  if (RESERVED.has(name) || !(pending || document.getElementById(PVUV_SCRIPT_ID))) return
  if (!pvuvPathAllowed(window.location.pathname, locales())) return
  const target = window as Window & { pvuv?: PvuvQueue }
  if (!target.pvuv) {
    const stub: PvuvQueue = Object.assign(
      (...args: unknown[]) => {
        stub.q = stub.q ?? []
        if (stub.q.length < MAX_QUEUED) stub.q.push(args)
      },
      { q: [] as unknown[][] },
    )
    target.pvuv = stub
    queueStub = stub
  }
  const pvuv = target.pvuv
  pvuv('event', name.slice(0, 64), { ...props })
}

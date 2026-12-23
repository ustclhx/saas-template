import { resolvePlausibleSite } from '@saas/config'
import {
  analyticsDevice,
  analyticsProps,
  analyticsUrl,
  type ClientAnalyticsEvent,
  captureFirstTouch,
  encodeFirstTouch,
  FIRST_TOUCH_COOKIE,
  FIRST_TOUCH_MAX_AGE_SECONDS,
  parseFirstTouch,
  plausibleEventName,
  readCookie,
} from '@saas/shared/analytics'
import { isTokenAddress } from '@saas/shared/route-path'
import { getLocale } from '../../paraglide/runtime.js'
import { templateConfig } from '../../server/template-config.ts'
import { isAppAreaPath } from '../i18n/app-area.ts'
import { installClarityGate, stopClarity } from './clarity-gate.ts'
import { mayCapture } from './client.ts'
import { type MultiSiteConfig, PLAUSIBLE_CONFIG_ID } from './head.ts'
import { loadPvuv, sendPvuvEvent } from './pvuv.ts'
import { sawTokenAddress } from './token-address.ts'

interface PlausibleQueue {
  (event: string, options: { u: string; props: Record<string, string> }): void
  q?: unknown[]
}
type AnalyticsWindow = Window & {
  plausible?: PlausibleQueue
  posthog?: { capture(event: string, properties: Record<string, unknown>): void }
}

const MAX_QUEUED = 100
const NOT_TRACKED = /^\/(?:admin|api)(?:\/|$)/

/** 无 Cookie 统计也尊重 DNT / GPC；后台与接口路径从不上报。 */
function trackingAllowed(): boolean {
  if (typeof window === 'undefined' || NOT_TRACKED.test(window.location.pathname)) return false
  const nav = navigator as Navigator & { globalPrivacyControl?: boolean }
  const dnt = nav.doNotTrack ?? (window as Window & { doNotTrack?: string }).doNotTrack
  return !(dnt === '1' || dnt === 'yes' || nav.globalPrivacyControl === true)
}

function providerAllowed(): boolean {
  const { analytics } = templateConfig.features
  if (analytics === false) return false
  return analytics === 'posthog' ? mayCapture(templateConfig) : true
}

function firstTouchCookie() {
  return readCookie(document.cookie, FIRST_TOUCH_COOKIE)
}

/** 只写一次：已有 Cookie 时不覆盖，后续来访不会改变首触来源。 */
export function ensureFirstTouch() {
  if (!trackingAllowed() || !providerAllowed() || firstTouchCookie()) return
  const touch = captureFirstTouch({
    url: new URL(window.location.href),
    referrer: document.referrer,
    userAgent: navigator.userAgent,
  })
  const secure = window.location.protocol === 'https:' ? '; Secure' : ''
  // biome-ignore lint/suspicious/noDocumentCookie: 首触需在注册请求中随 Cookie 到达服务端，且公开页可能是静态预渲染。
  document.cookie = `${FIRST_TOUCH_COOKIE}=${encodeFirstTouch(touch)}; Path=/; Max-Age=${FIRST_TOUCH_MAX_AGE_SECONDS}; SameSite=Lax${secure}`
}

const CLARITY_SCRIPT_ID = 'saas-clarity'
const PLAUSIBLE_SCRIPT_ID = 'saas-plausible-script'

/** 读取多站内联配置；单站页面没有该元素，内容异常时同样按单站处理（不会自行插入脚本）。 */
function multiSiteConfig(): MultiSiteConfig | null {
  const text = document.getElementById(PLAUSIBLE_CONFIG_ID)?.textContent
  if (!text) return null
  try {
    const value = JSON.parse(text) as Partial<MultiSiteConfig>
    if (
      !value.sites ||
      typeof value.sites !== 'object' ||
      typeof value.fallback !== 'string' ||
      typeof value.scriptUrl !== 'string'
    )
      return null
    return value as MultiSiteConfig
  } catch {
    return null
  }
}

/**
 * manual 脚本只在加载时读取 data-domain，按次调用改不了 site：多站时按当前访问域名选出 site，
 * 再插入一次脚本；在此之前的事件留在 window.plausible.q，脚本加载后按序补发。
 */
function loadPlausible(scriptUrl: string, domain: string) {
  if (document.getElementById(PLAUSIBLE_SCRIPT_ID)) return
  const script = document.createElement('script')
  script.id = PLAUSIBLE_SCRIPT_ID
  script.defer = true
  script.src = scriptUrl
  script.setAttribute('data-domain', domain)
  document.head.appendChild(script)
}

/** 已发出重载的地址：重载生效前（以及开发模式把 effect 跑两遍时）同一地址不再重复；换了地址后清掉。 */
let reloadingAt: string | undefined

/** 等新文档的最长时间。到时还没换掉（网络太慢，或重载被用户、浏览器取消）就放弃这次重载，免得页面一直点不动 */
const RELOAD_WAIT_MS = 10_000
let reloadTimer: ReturnType<typeof setTimeout> | undefined

/** 重载发出后旧页面不可操作：此时在表单里填写的内容，新文档一到就没了。在 layout effect 里设置，先于首次绘制。 */
function lockPage() {
  clearTimeout(reloadTimer)
  document.documentElement.inert = true
  reloadTimer = setTimeout(() => {
    // 先取消重载再恢复操作，之后填写的内容不会被迟到的新文档清掉。旧文档留了下来，Clarity 就地停掉；Cloudflare 由守门代码拦着
    window.stop()
    stopClarity()
    unlockPage()
  }, RELOAD_WAIT_MS)
}

function unlockPage() {
  if (reloadTimer === undefined) return
  clearTimeout(reloadTimer)
  reloadTimer = undefined
  document.documentElement.inert = false
}

/**
 * 每次地址变化（含只变查询参数）后判断一次是否整页重载，换成不带这些脚本的新文档。Cloudflare 与 Clarity 共用这一处，同时启用也只重载一次：
 * - Clarity 已插入的文档进入应用区：脚本会持续录制，只能整页卸载；
 * - 站内进入带令牌的地址，而文档输出过 Cloudflare 脚本（守门代码 cloudflareGuardScript 定义了 `__cfBeacon`，不管脚本是否下载完）
 *   或插入过 Clarity。重载生效前由守门代码与 clarity-gate.ts 拦住上报。只看地址栏当前的地址：快速后退又前进、已离开时不重载。
 *   文档本来就是在带令牌的地址打开的（预渲染页带着 `?token=`，服务端输出不看查询参数）重载也换不掉脚本，不重载，免得循环。
 * 从发出重载到新文档到达，页面不可操作（{@link lockPage}）；其间离开了需要重载的地址就立即恢复。
 */
export function reloadTrackedPage() {
  const { location } = window
  const clarity = Boolean(document.getElementById(CLARITY_SCRIPT_ID))
  const needed =
    (clarity && isAppAreaPath(location.pathname)) ||
    ((clarity || '__cfBeacon' in window) &&
      isTokenAddress(location.pathname, location.search) &&
      !openedAtTokenAddress())
  if (!needed) {
    reloadingAt = undefined
    unlockPage()
    return
  }
  if (reloadingAt === location.href) return
  reloadingAt = location.href
  lockPage()
  location.reload()
}

function openedAtTokenAddress(): boolean {
  const [opened] = performance.getEntriesByType('navigation')
  if (!opened) return true
  const { pathname, search } = new URL(opened.name, window.location.origin)
  return isTokenAddress(pathname, search)
}

/**
 * 可选热力图：默认关闭，只看公开页面，到过带令牌地址的文档不启动，且不进入任何事件字典（不作为转化真相源）。
 * 由客户端注入才能判断 DNT / GPC。脚本加载后会持续录制，进入应用区或带令牌的地址时由 {@link reloadTrackedPage} 整页卸载，
 * 这一步只影响主动开启 Clarity 的站点。
 */
export function startClarity(pathname: string) {
  const id = templateConfig.analytics.clarityProjectId.trim()
  if (!id || !/^[a-z0-9]+$/i.test(id)) return
  if (document.getElementById(CLARITY_SCRIPT_ID)) return
  if (isAppAreaPath(pathname) || sawTokenAddress() || !trackingAllowed()) return
  // 插入脚本之前先装好出站闸
  installClarityGate()
  const script = document.createElement('script')
  script.id = CLARITY_SCRIPT_ID
  script.async = true
  script.src = `https://www.clarity.ms/tag/${id}`
  document.head.appendChild(script)
}

/**
 * 可选的 pvuv.ai 页面统计：与 Cloudflare Web Analytics 一样是附加的流量统计，不需要同意弹窗，
 * 但同样随 features.analytics = false 关闭并尊重 DNT / GPC；只在公开页面、头部有 #saas-pvuv 配置时插入脚本。
 * 等浏览器空闲再加载传输闸分包，返回的 Promise 在插入（或放弃插入）后完成。
 */
export function startPvuv(pathname: string): Promise<boolean> {
  if (templateConfig.features.analytics === false || !trackingAllowed())
    return Promise.resolve(false)
  return loadPvuv(pathname)
}

/**
 * 统一埋点入口。注册与付款事件由服务端上报，类型上不接受；
 * 脚本未注入（未配置或本环境关闭）时静默跳过。
 */
export function trackEvent(event: ClientAnalyticsEvent, input: { plan?: string } = {}) {
  if (!trackingAllowed() || !providerAllowed()) return
  const touch = parseFirstTouch(firstTouchCookie())
  const props = analyticsProps({
    source: touch?.source,
    landing_path: touch?.landingPath,
    locale: getLocale(),
    plan: input.plan,
    device: analyticsDevice(navigator.userAgent),
  })
  // 页面浏览由 f.js 自行统计；其余事件只在公开页面、解析到 site 时转发（规则见 pvuv.ts）
  if (event !== 'page_view') sendPvuvEvent(event, { ...props })
  const target = window as AnalyticsWindow
  if (templateConfig.features.analytics === 'posthog') {
    // 页面浏览由 startPostHog 负责，避免重复计数。SDK 自带当前地址，还会把它存进会话属性，带令牌时连调用都不能有。
    if (event !== 'page_view' && !sawTokenAddress()) target.posthog?.capture(event, { ...props })
    return
  }
  const multi = multiSiteConfig()
  if (multi) {
    const domain = resolvePlausibleSite(multi.sites, multi.fallback, window.location.hostname)
    if (!domain) {
      // 未登记且无兜底的访问域名（如 workers.dev 预览）不统计：不插入脚本，清空队列也不再排队。
      if (target.plausible?.q) target.plausible.q.length = 0
      return
    }
    loadPlausible(multi.scriptUrl, domain)
  }
  // 不能以 DOM 中的脚本标签判断是否启用：hydration 与导航时 head 会重新插入标签，
  // 此时页面 effect 已先执行。一律先进队列，脚本加载后按序回放；未配置的站点队列无人消费，限长丢弃。
  const plausible: PlausibleQueue =
    target.plausible ??
    Object.assign(
      (...args: unknown[]) => {
        plausible.q = plausible.q ?? []
        if (plausible.q.length < MAX_QUEUED) plausible.q.push(args)
      },
      { q: [] as unknown[] },
    )
  target.plausible = plausible
  plausible(plausibleEventName(event), {
    u: analyticsUrl(new URL(window.location.href)),
    props: { ...props },
  })
}

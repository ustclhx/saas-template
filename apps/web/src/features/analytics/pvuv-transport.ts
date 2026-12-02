import { rewritePvuvReport } from './pvuv-rewrite.ts'

/**
 * pvuv 上报请求的改写闸（与模板 saas-template 的 pvuv-transport.ts 导出一致，可互相替换；本文件是超集）。
 *
 * f.js 只经全局 `fetch(api + "/in", { body: JSON 字符串 })` 与 `navigator.sendBeacon(api + "/in", JSON 字符串)`
 * 发送，调用时才读取这两个属性。插入 f.js 之前安装：
 * - fetch / sendBeacon 发往上报 origin 的请求：只放行 `<api>/in`（路径不同或带查询串、hash 时丢弃），
 *   正文交给改写函数；正文不是字符串、改写函数抛错或返回 null 时整个请求丢弃（fetch 返回本地 204，不发网络请求；
 *   sendBeacon 返回 false）。
 * - XMLHttpRequest、WebSocket、EventSource 指向上报主机时直接抛错。
 * - img / iframe / script / link / form / source 等元素的地址属性（含 setAttribute）指向上报主机时不写入，
 *   挡住图片信标之类的方式：本站 CSP 目前是 Report-Only，不能依赖它拦截。
 * f.js 是远程脚本，传输方式可能变化；scripts/check-pvuv-fjs.mjs 每晚巡检，变化时报警。
 */

/** 改写函数：输入 f.js 的 JSON 正文，返回改写后的正文；无法安全处理时返回 null。 */
export type PvuvReportRewrite = (body: string) => string | null

type FetchInput = Parameters<typeof fetch>[0]

export interface PvuvTransportTarget {
  fetch: typeof fetch
  navigator: Pick<Navigator, 'sendBeacon'>
  XMLHttpRequest?: { prototype: Pick<XMLHttpRequest, 'open'> }
  location?: Pick<Location, 'href'>
  /** 浏览器中还会包住 WebSocket、EventSource、Element 与各 HTML 元素原型（按名称读取，测试目标可省略） */
  [name: string]: unknown
}

let installed = false

const ELEMENT_URL_PROPERTIES: readonly (readonly [string, string])[] = [
  ['HTMLImageElement', 'src'],
  ['HTMLImageElement', 'srcset'],
  ['HTMLIFrameElement', 'src'],
  ['HTMLFrameElement', 'src'],
  ['HTMLScriptElement', 'src'],
  ['HTMLLinkElement', 'href'],
  ['HTMLFormElement', 'action'],
  ['HTMLSourceElement', 'src'],
  ['HTMLSourceElement', 'srcset'],
  ['HTMLMediaElement', 'src'],
  ['HTMLEmbedElement', 'src'],
  ['HTMLObjectElement', 'data'],
  ['HTMLAnchorElement', 'ping'],
  ['HTMLInputElement', 'src'],
  ['HTMLInputElement', 'formAction'],
  ['HTMLButtonElement', 'formAction'],
]
const ELEMENT_URL_ATTRIBUTES = new Set([
  'src',
  'srcset',
  'href',
  'action',
  'formaction',
  'data',
  'ping',
  'poster',
  'background',
])

/** 请求地址：字符串、URL（按 href 读取，不依赖 instanceof）或 Request */
function requestUrl(input: FetchInput): string {
  if (typeof input === 'string') return input
  if ('href' in input && typeof input.href === 'string') return input.href
  if ('url' in input && typeof input.url === 'string') return input.url
  return String(input)
}

const isRequest = (input: FetchInput): input is Request =>
  typeof input === 'object' && 'url' in input && typeof input.clone === 'function'

/**
 * 安装闸（幂等）。`api` 为 f.js 的 data-api（上报地址的 origin）。`rewrite` 默认按当前 origin 与默认规则调用
 * {@link rewritePvuvReport}；项目应传入绑定了本站主机、语言等配置的改写函数。只拦截指向上报主机的请求，其他原样放行。
 */
export function installPvuvTransportGuard(
  api: string,
  rewrite?: PvuvReportRewrite,
  // 浏览器中 globalThis 就是 window；f.js 调用的正是这几个全局属性
  target: PvuvTransportTarget = globalThis as unknown as PvuvTransportTarget,
) {
  if (installed) return
  installed = true
  const report = new URL(api)
  const reportHost = report.host.toLowerCase()
  const reportUrl = `${report.origin}/in`
  const here = () => target.location?.href
  const apply: PvuvReportRewrite =
    rewrite ??
    ((body) =>
      rewritePvuvReport(body, { origin: new URL(here() ?? 'https://invalid.invalid').origin }))

  /** 是否指向上报主机：先按 URL 解析，再按子串兜底（srcset 等多值属性）；解析不了按指向处理（失败关闭） */
  const toReport = (value: unknown): boolean => {
    const text =
      typeof value === 'string'
        ? value
        : value instanceof URL
          ? value.href
          : typeof value === 'object' && value !== null && 'url' in value
            ? String((value as { url: unknown }).url)
            : String(value)
    if (text.toLowerCase().includes(reportHost)) return true
    try {
      return new URL(text, here()).host.toLowerCase() === reportHost
    } catch {
      return true
    }
  }
  const isReportEndpoint = (value: string | URL): boolean => {
    try {
      const url = new URL(value, here())
      return `${url.origin}${url.pathname}` === reportUrl && !url.search && !url.hash
    } catch {
      return false
    }
  }
  const safely = (body: unknown): string | null => {
    if (typeof body !== 'string') return null
    try {
      return apply(body)
    } catch {
      return null
    }
  }
  const blocked = () => new Error('pvuv: request to the report host is blocked')

  const originalFetch = target.fetch
  target.fetch = async (input: FetchInput, init?: RequestInit) => {
    const url = requestUrl(input)
    if (!toReport(url)) return originalFetch(input, init)
    // 丢弃时返回 204：f.js 只在 200 时读响应，不会重试
    const dropped = () => new Response(null, { status: 204 })
    if (!isReportEndpoint(url)) return dropped()
    const body =
      init?.body !== undefined
        ? init.body
        : isRequest(input)
          ? await input.clone().text()
          : undefined
    const rewritten = safely(body)
    if (rewritten === null) return dropped()
    // Request 对象：只取方法与头，正文换成改写结果，地址用规范的上报地址
    if (isRequest(input))
      return originalFetch(reportUrl, {
        method: input.method,
        headers: input.headers,
        keepalive: input.keepalive,
        ...init,
        body: rewritten,
      })
    return originalFetch(reportUrl, { ...init, body: rewritten })
  }

  const nav = target.navigator
  const originalBeacon = nav.sendBeacon?.bind(nav)
  if (originalBeacon)
    nav.sendBeacon = (url: string | URL, data?: BodyInit | null) => {
      if (!toReport(url)) return originalBeacon(url, data)
      if (!isReportEndpoint(url)) return false
      const rewritten = safely(data)
      return rewritten === null ? false : originalBeacon(url, rewritten)
    }

  const xhr = target.XMLHttpRequest?.prototype
  if (xhr) {
    const originalOpen = xhr.open
    xhr.open = function (this: XMLHttpRequest, ...args: Parameters<XMLHttpRequest['open']>) {
      if (toReport(args[1])) throw blocked()
      return (originalOpen as (...rest: typeof args) => void).apply(this, args)
    } as XMLHttpRequest['open']
  }

  for (const name of ['WebSocket', 'EventSource']) {
    const Original = target[name] as (new (...args: unknown[]) => object) | undefined
    if (typeof Original !== 'function') continue
    target[name] = new Proxy(Original, {
      construct(Target, args: unknown[], newTarget) {
        if (toReport(args[0])) throw blocked()
        return Reflect.construct(Target, args, newTarget)
      },
    })
  }

  for (const [className, property] of ELEMENT_URL_PROPERTIES) {
    const prototype = (target[className] as { prototype?: object } | undefined)?.prototype
    if (!prototype) continue
    const descriptor = Object.getOwnPropertyDescriptor(prototype, property)
    if (!descriptor?.set || !descriptor.configurable) continue
    const originalSet = descriptor.set
    Object.defineProperty(prototype, property, {
      ...descriptor,
      set(this: Element, value: unknown) {
        if (toReport(value)) return
        originalSet.call(this, value)
      },
    })
  }

  const element = (target.Element as { prototype?: Element } | undefined)?.prototype
  if (element) {
    const originalSetAttribute = element.setAttribute
    element.setAttribute = function setAttribute(this: Element, name: string, value: string) {
      if (ELEMENT_URL_ATTRIBUTES.has(String(name).toLowerCase()) && toReport(value)) return
      originalSetAttribute.call(this, name, value)
    } as typeof element.setAttribute
    const originalSetAttributeNS = element.setAttributeNS
    element.setAttributeNS = function setAttributeNS(
      this: Element,
      namespace: string | null,
      name: string,
      value: string,
    ) {
      const local = String(name).split(':').pop()?.toLowerCase() ?? ''
      if (ELEMENT_URL_ATTRIBUTES.has(local) && toReport(value)) return
      originalSetAttributeNS.call(this, namespace, name, value)
    } as typeof element.setAttributeNS
  }
}

/** 只供测试：允许重新安装。 */
export function resetPvuvTransportGuardForTest() {
  installed = false
}

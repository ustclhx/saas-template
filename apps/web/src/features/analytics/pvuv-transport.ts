/**
 * pvuv 上报请求的改写闸（add-growth-autoprovision 决策 7「敏感地址」的主防线，与 xuanxue-saas 统一）。
 *
 * f.js 只经全局 `fetch(api + "/in" | "/v", { body: JSON 字符串 })` 与 `navigator.sendBeacon(api + "/in", JSON 字符串)`
 * 发送，调用时才读取这两个属性。插入 f.js 之前包住它们：发往上报地址的请求，把正文交给改写函数，
 * 改写函数返回新正文或 null（丢弃）。失败关闭：正文不是字符串、改写函数抛错或返回 null 时整个请求丢弃。
 * XMLHttpRequest 发往上报地址一律拒绝（f.js 不用它，出现就说明传输方式变了）。
 */

/** 改写函数：输入 f.js 的 JSON 正文，返回改写后的正文；无法安全处理时返回 null。 */
export type PvuvReportRewrite = (body: string) => string | null

/**
 * 待接入：xuanxue-saas 正在实现的纯函数（本站地址只留 origin + pathname、查询串只留 utm_*、去 hash、
 * 路径令牌折叠、外站地址只留 origin，结构不符或出现未处理的地址字段时返回 null）。
 * 接入前用最严格的占位：发往上报地址的请求一律丢弃。
 */
export const rewritePvuvReport: PvuvReportRewrite = () => null

type FetchInput = Parameters<typeof fetch>[0]

function requestUrl(input: FetchInput): string {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.href
  return input.url
}

let installed = false

export interface PvuvTransportTarget {
  fetch: typeof fetch
  navigator: Pick<Navigator, 'sendBeacon'>
  XMLHttpRequest?: { prototype: Pick<XMLHttpRequest, 'open'> }
  location?: Pick<Location, 'href'>
}

/**
 * 安装闸（幂等）。`api` 为 f.js 的 data-api（上报地址的 origin），`rewrite` 默认是上面的改写函数。
 * 只拦截发往该 origin 的请求，其他请求原样放行。
 */
export function installPvuvTransportGuard(
  api: string,
  rewrite: PvuvReportRewrite = rewritePvuvReport,
  // 浏览器中 globalThis 就是 window；f.js 调用的正是这几个全局属性
  target: PvuvTransportTarget = globalThis as unknown as PvuvTransportTarget,
) {
  if (installed) return
  installed = true
  const origin = new URL(api).origin
  const toReport = (url: string | URL) => {
    try {
      return new URL(url, target.location?.href).origin === origin
    } catch {
      // 解析不了的地址不可能是 f.js 发的上报，按失败关闭处理
      return true
    }
  }
  const safely = (body: unknown): string | null => {
    if (typeof body !== 'string') return null
    try {
      return rewrite(body)
    } catch {
      return null
    }
  }

  const originalFetch = target.fetch
  target.fetch = async (input: FetchInput, init?: RequestInit) => {
    if (!toReport(requestUrl(input))) return originalFetch(input, init)
    const body =
      init?.body !== undefined
        ? init.body
        : input instanceof Request
          ? await input.clone().text()
          : undefined
    const rewritten = safely(body)
    // 丢弃时返回 204：f.js 只在 200 时读响应，不会重试
    if (rewritten === null) return new Response(null, { status: 204 })
    if (input instanceof Request)
      return originalFetch(new Request(input, { ...init, body: rewritten }))
    return originalFetch(input, { ...init, body: rewritten })
  }

  const nav = target.navigator
  const originalBeacon = nav.sendBeacon?.bind(nav)
  if (originalBeacon)
    nav.sendBeacon = (url: string | URL, data?: BodyInit | null) => {
      if (!toReport(url)) return originalBeacon(url, data)
      const rewritten = safely(data)
      return rewritten === null ? false : originalBeacon(url, rewritten)
    }

  const xhr = target.XMLHttpRequest?.prototype
  if (xhr) {
    const originalOpen = xhr.open
    xhr.open = function (this: XMLHttpRequest, ...args: Parameters<XMLHttpRequest['open']>) {
      if (toReport(args[1]))
        throw new Error('pvuv: XMLHttpRequest to the report endpoint is blocked')
      return (originalOpen as (...rest: typeof args) => void).apply(this, args)
    } as XMLHttpRequest['open']
  }
}

/** 只供测试：允许重新安装。 */
export function resetPvuvTransportGuardForTest() {
  installed = false
}

import { rewritePvuvReport } from './pvuv-rewrite.ts'

/**
 * pvuv 上报请求的改写闸（与模板 saas-template 的 pvuv-transport.ts 导出一致，可互相替换；本文件是超集）。
 *
 * f.js 只经全局 `fetch(api + "/in", { body: JSON 字符串 })` 与 `navigator.sendBeacon(api + "/in", JSON 字符串)`
 * 发送，调用时才读取这两个属性。插入 f.js 之前安装，并用 {@link pvuvTransportGuardActive} 确认装好：
 * - fetch、fetchLater（存在时）、sendBeacon（包在 `Navigator.prototype` 上，`call` 调用也经过）发往上报主机的请求：
 *   只放行 `<api>/in`（路径不同或带查询串、hash 时丢弃），正文交给改写函数；正文不是字符串、改写函数抛错或返回 null
 *   时整个请求丢弃（fetch 返回本地 204，不发网络请求；sendBeacon 返回 false；fetchLater 返回未激活的结果）。
 * - XMLHttpRequest、WebSocket、EventSource 指向上报主机时直接抛错。
 * - img / iframe / script / link / form / source 等元素的地址属性（含 setAttribute）指向上报主机时不写入，
 *   挡住图片信标之类的方式：本站 CSP 目前是 Report-Only，不能依赖它拦截。
 *   仍拦不到 innerHTML、CSS 背景图、Worker 内请求等写法（现有 f.js 都没有使用，另行评估强制执行的 CSP）。
 * 判断「指向上报主机」按解析后的主机名比较；解析不了的地址不会发到上报主机，原样交给浏览器处理。
 * 丢弃次数记在 `window.__pvuvDropped`（{@link pvuvDropCounts}），e2e 与排查用。
 * f.js 是远程脚本，传输方式可能变化；scripts/check-pvuv-fjs.mjs 每晚核对 f.js 的哈希，变化时报警。
 */

/** 改写函数：输入 f.js 的 JSON 正文，返回改写后的正文；无法安全处理时返回 null。 */
export type PvuvReportRewrite = (body: string) => string | null

type FetchInput = Parameters<typeof fetch>[0]

export interface PvuvTransportTarget {
  fetch: typeof fetch
  navigator: Pick<Navigator, 'sendBeacon'>
  XMLHttpRequest?: { prototype: Pick<XMLHttpRequest, 'open'> }
  location?: Pick<Location, 'href'>
  /** 浏览器中还会包住 Navigator、fetchLater、WebSocket、EventSource、Element 与各 HTML 元素原型（按名称读取） */
  [name: string]: unknown
}

export interface PvuvDropCounts {
  /** 整个请求被丢弃（正文无法改写、路径不对、传输方式被拦截） */
  requests: number
  /** 改写时丢弃的单条事件 */
  events: number
  /** 改写时删除的字段 */
  fields: number
}

/** 本模块创建的包装函数（模块私有，页面里的其他脚本无法伪造） */
const wrappers = new WeakSet<object>()
/**
 * 已经过本模块改写的请求：外层包装把它放进 init，内层包装（别的库在装闸之后又包了一层 fetch，
 * 重新安装时会再包一层，见 {@link installPvuvTransportGuard}）看到后直接放行，避免重复改写与重复计数。
 */
const PASSED = Symbol('pvuv.transport.passed')
/**
 * sendBeacon 的重入标记：外层包装把改写后的正文交给下一层期间置位，内层包装看到后直接放行。
 * 依赖的假设：sendBeacon 及其外面各层包装都是同步调用，置位与复位之间不会让出执行权，
 * 所以这期间不可能插入另一次 sendBeacon 调用。别的库若把 sendBeacon 包成异步再转发，
 * 转发时标记已复位，内层会把已改写的正文再改写一次：结果幂等，只是丢弃计数可能多记，不会放行未改写的正文。
 * 页面里的其他脚本无法读写这个模块私有变量。
 */
let beaconPassing = false
const DROPS_KEY = '__pvuvDropped'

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

/** 当前目标上的丢弃计数（不存在时创建） */
export function pvuvDropCounts(
  target: PvuvTransportTarget = globalThis as unknown as PvuvTransportTarget,
): PvuvDropCounts {
  const existing = target[DROPS_KEY] as PvuvDropCounts | undefined
  if (existing) return existing
  const counts: PvuvDropCounts = { requests: 0, events: 0, fields: 0 }
  target[DROPS_KEY] = counts
  return counts
}

/** 记一次丢弃（改写函数的 onDrop 也可调用它） */
export function recordPvuvDrop(
  kind: keyof PvuvDropCounts,
  target: PvuvTransportTarget = globalThis as unknown as PvuvTransportTarget,
) {
  pvuvDropCounts(target)[kind] += 1
}

function mark<T extends object>(value: T): T {
  wrappers.add(value)
  return value
}

function isWrapped(value: unknown): boolean {
  return typeof value === 'function' && wrappers.has(value)
}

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
 * 传输闸是否已在目标上生效：fetch 与 sendBeacon（存在时）都是包装函数。
 * 插入 f.js 之前必须确认，否则不插入（半装状态下加载 f.js 会失败开放）。
 */
export function pvuvTransportGuardActive(
  target: PvuvTransportTarget = globalThis as unknown as PvuvTransportTarget,
): boolean {
  if (!isWrapped(target.fetch)) return false
  const beacon = (target.navigator as { sendBeacon?: unknown }).sendBeacon
  return beacon === undefined || isWrapped(beacon)
}

/**
 * 安装闸（幂等）。`api` 为 f.js 的 data-api（上报地址的 origin）。`rewrite` 默认按当前 origin 与默认规则调用
 * {@link rewritePvuvReport}；项目应传入绑定了本站主机、语言等配置的改写函数。只拦截指向上报主机的请求，其他原样放行。
 * 每一步都先检查是否已包过；全部装完才记为已安装，中途抛错时下次调用会补装剩余部分。
 * 别的库在装闸之后又包了一层 fetch（或 sendBeacon）时，当前的 fetch 不再是本模块的包装，无法确认它最终会调用到
 * 本模块的包装（也可能直接调用它先前保存的原生 fetch），所以再次安装时按失败关闭再包一层；
 * 内外两层通过 {@link PASSED} 标记协作，同一请求只改写、计数一次。
 */
export function installPvuvTransportGuard(
  api: string,
  rewrite?: PvuvReportRewrite,
  // 浏览器中 globalThis 就是 window；f.js 调用的正是这几个全局属性
  target: PvuvTransportTarget = globalThis as unknown as PvuvTransportTarget,
) {
  if (installed && pvuvTransportGuardActive(target)) return
  const report = new URL(api)
  const reportHost = report.hostname.toLowerCase().replace(/\.$/, '')
  const reportUrl = `${report.origin}/in`
  const here = () => target.location?.href
  const apply: PvuvReportRewrite =
    rewrite ??
    ((body) =>
      rewritePvuvReport(body, { origin: new URL(here() ?? 'https://invalid.invalid').origin }))
  const drop = () => recordPvuvDrop('requests', target)

  /** 解析后的主机名是否为上报主机；解析不了的地址不可能到达上报主机 */
  const hostIsReport = (text: string): boolean => {
    try {
      return new URL(text, here()).hostname.toLowerCase().replace(/\.$/, '') === reportHost
    } catch {
      return false
    }
  }
  const toReport = (value: unknown): boolean => {
    if (typeof value === 'string') return hostIsReport(value)
    if (typeof value === 'object' && value !== null) {
      if ('href' in value && typeof value.href === 'string') return hostIsReport(value.href)
      if ('url' in value && typeof value.url === 'string') return hostIsReport(value.url)
    }
    return hostIsReport(String(value))
  }
  /**
   * 元素属性：先按浏览器解析地址的规则去掉其中的制表符与换行（`in.pv\nuv.ai` 实际请求的是上报主机），
   * 再判断整串；srcset / ping 是多值属性，另外逐个候选地址判断。
   */
  const attributeToReport = (value: unknown, multi: boolean): boolean => {
    const text = String(value).replace(/[\t\n\r]/g, '')
    if (hostIsReport(text.trim())) return true
    return (
      multi &&
      String(value)
        .split(/[,\s]+/)
        .some((candidate) => candidate !== '' && hostIsReport(candidate))
    )
  }
  const MULTI_VALUE = new Set(['srcset', 'ping'])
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
  const blocked = () => {
    drop()
    return new Error('pvuv: request to the report host is blocked')
  }

  if (!isWrapped(target.fetch)) {
    const originalFetch = target.fetch
    target.fetch = mark(async (input: FetchInput, init?: RequestInit) => {
      const url = requestUrl(input)
      if (!toReport(url) || (init as Record<symbol, unknown> | undefined)?.[PASSED])
        return originalFetch(input, init)
      // 丢弃时返回 204，不触发 f.js 的两种后续处理：仍允许 Cookie 且访客未明确同意时读 200 / 503 响应里的撤回指令；
      // 常规 fetch 遇网络失败或 HTTP 500 及以上时重试一次，离页后备 fetch 不重试
      const dropped = () => {
        drop()
        return new Response(null, { status: 204 })
      }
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
          [PASSED]: true,
        } as RequestInit)
      return originalFetch(reportUrl, { ...init, body: rewritten, [PASSED]: true } as RequestInit)
    }) as typeof fetch
  }

  const originalFetchLater = target.fetchLater as
    | ((input: FetchInput, init?: RequestInit) => unknown)
    | undefined
  if (typeof originalFetchLater === 'function' && !isWrapped(originalFetchLater)) {
    target.fetchLater = mark((input: FetchInput, init?: RequestInit) => {
      if (!toReport(requestUrl(input)) || (init as Record<symbol, unknown> | undefined)?.[PASSED])
        return originalFetchLater.call(target, input, init)
      const rewritten =
        isReportEndpoint(requestUrl(input)) && !isRequest(input) ? safely(init?.body) : null
      if (rewritten === null) {
        drop()
        return { activated: false }
      }
      return originalFetchLater.call(target, reportUrl, {
        ...init,
        body: rewritten,
        [PASSED]: true,
      })
    })
  }

  // sendBeacon 包在原型上（`Navigator.prototype.sendBeacon.call(navigator, …)` 也经过）；
  // 实例上另有自有属性时（测试替身、扩展注入）同样包住
  const beaconWrapper = (original: Navigator['sendBeacon']) =>
    mark(function sendBeacon(this: Navigator, url: string | URL, data?: BodyInit | null) {
      if (!toReport(url) || beaconPassing) return original.call(this, url, data)
      if (!isReportEndpoint(url)) {
        drop()
        return false
      }
      const rewritten = safely(data)
      if (rewritten === null) {
        drop()
        return false
      }
      // 只在同步调用下一层期间置位（见 beaconPassing 的说明）
      beaconPassing = true
      try {
        return original.call(this, reportUrl, rewritten)
      } finally {
        beaconPassing = false
      }
    })
  const navigatorPrototype = (target.Navigator as { prototype?: Navigator } | undefined)?.prototype
  if (
    navigatorPrototype &&
    typeof navigatorPrototype.sendBeacon === 'function' &&
    !isWrapped(navigatorPrototype.sendBeacon)
  )
    navigatorPrototype.sendBeacon = beaconWrapper(navigatorPrototype.sendBeacon)
  const nav = target.navigator as Navigator
  if (typeof nav.sendBeacon === 'function' && !isWrapped(nav.sendBeacon))
    nav.sendBeacon = beaconWrapper(nav.sendBeacon)

  const xhr = target.XMLHttpRequest?.prototype
  if (xhr && !isWrapped(xhr.open)) {
    const originalOpen = xhr.open
    xhr.open = mark(function open(
      this: XMLHttpRequest,
      ...args: Parameters<XMLHttpRequest['open']>
    ) {
      if (toReport(args[1])) throw blocked()
      return (originalOpen as (...rest: typeof args) => void).apply(this, args)
    }) as XMLHttpRequest['open']
  }

  for (const name of ['WebSocket', 'EventSource']) {
    const Original = target[name] as (new (...args: unknown[]) => object) | undefined
    if (typeof Original !== 'function' || isWrapped(Original)) continue
    target[name] = mark(
      new Proxy(Original, {
        construct(Target, args: unknown[], newTarget) {
          if (toReport(args[0])) throw blocked()
          return Reflect.construct(Target, args, newTarget)
        },
      }),
    )
  }

  for (const [className, property] of ELEMENT_URL_PROPERTIES) {
    const prototype = (target[className] as { prototype?: object } | undefined)?.prototype
    if (!prototype) continue
    const descriptor = Object.getOwnPropertyDescriptor(prototype, property)
    if (!descriptor?.set || !descriptor.configurable || isWrapped(descriptor.set)) continue
    const originalSet = descriptor.set
    Object.defineProperty(prototype, property, {
      ...descriptor,
      set: mark(function set(this: Element, value: unknown) {
        if (attributeToReport(value, MULTI_VALUE.has(property.toLowerCase()))) {
          drop()
          return
        }
        originalSet.call(this, value)
      }),
    })
  }

  const element = (target.Element as { prototype?: Element } | undefined)?.prototype
  if (element && !isWrapped(element.setAttribute)) {
    const originalSetAttribute = element.setAttribute
    element.setAttribute = mark(function setAttribute(this: Element, name: string, value: string) {
      const lower = String(name).toLowerCase()
      if (ELEMENT_URL_ATTRIBUTES.has(lower) && attributeToReport(value, MULTI_VALUE.has(lower))) {
        drop()
        return
      }
      originalSetAttribute.call(this, name, value)
    }) as typeof element.setAttribute
  }
  if (element && !isWrapped(element.setAttributeNS)) {
    const originalSetAttributeNS = element.setAttributeNS
    element.setAttributeNS = mark(function setAttributeNS(
      this: Element,
      namespace: string | null,
      name: string,
      value: string,
    ) {
      const local = String(name).split(':').pop()?.toLowerCase() ?? ''
      if (ELEMENT_URL_ATTRIBUTES.has(local) && attributeToReport(value, MULTI_VALUE.has(local))) {
        drop()
        return
      }
      originalSetAttributeNS.call(this, namespace, name, value)
    }) as typeof element.setAttributeNS
  }
  installed = true
}

/** 只供测试：允许重新安装。 */
export function resetPvuvTransportGuardForTest() {
  installed = false
}

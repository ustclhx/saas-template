// 发布后的短时间内，新版页面向另一个 Cloudflare 节点取脚本分块可能还是 404（新版资源尚未传到该节点），
// 页面停在不能交互的状态（xuanxue v0.1.62 发版实测约 40 秒）。脚本分块取不到时自动刷新一次。
//
// 只在下面全部成立时刷新，否则把原错误交回页面原有的处理（路由错误页等），保留当前页面：
// - 是「取不到脚本文件」（浏览器的动态导入失败消息），不是模块执行时抛的普通错误；
// - 浏览器没报告离线（离线时刷新只会换成浏览器错误页）；
// - 当前页面没有填了一半的表单、没有进行中的写请求（结账、退款等用 holdReloadDuring 包住）；
// - 全站共用的刷新记录（会话存储 RELOAD_KEY）在 RELOAD_WINDOW_MS 内没有刷过——启动入口和路由分块走同一份额度。
//
// TanStack Router 的懒加载组件遇到同类错误会按 `tanstack_router_reload:<错误消息>` 自己再刷一次。
// 这里每次处理都先写下它的记录，让刷新只由这里决定；会话存储写不进去时改掉错误消息开头，
// 让路由不再识别成缺块（错误对象不变，交回原有处理）。
export const RELOAD_KEY = 'chunk-reload:at'
export const RELOAD_WINDOW_MS = 5 * 60_000
const ROUTER_RELOAD_PREFIX = 'tanstack_router_reload:'

type ReloadTarget = Pick<Window, 'addEventListener' | 'sessionStorage'> & {
  location: Pick<Location, 'reload' | 'pathname'>
  navigator: Pick<Navigator, 'onLine'>
}

/** 浏览器「取不到动态导入的脚本」的错误（与 @tanstack/router-core 的 isModuleNotFoundError 同一组消息） */
export function isChunkLoadError(error: unknown): error is Error {
  const message = (error as { message?: unknown } | null)?.message
  return (
    typeof message === 'string' &&
    (message.startsWith('Failed to fetch dynamically imported module') ||
      message.startsWith('error loading dynamically imported module') ||
      message.startsWith('Importing a module script failed'))
  )
}

// ── 不能刷新的页面状态 ──────────────────────────────────────────

let holds = 0
let editedPath: string | null = null

/** 登记一段不能被自动刷新打断的写操作；返回解除函数。业务代码用 holdReloadDuring 包住写请求 */
export function holdReload(): () => void {
  holds++
  let released = false
  return () => {
    if (released) return
    released = true
    holds--
  }
}

/**
 * 写请求（结账、退款申请、后台退款审核、付款回跳确认等）发出时登记、请求结束才解除，
 * 与组件挂载卸载无关：请求还挂着时离开页面，脚本分块失效也不会自动刷新打断它。
 */
export async function holdReloadDuring<T>(request: () => Promise<T>): Promise<T> {
  const release = holdReload()
  try {
    return await request()
  } finally {
    release()
  }
}

/** 用户在当前页面改过表单字段（或有登记的写操作）时不自动刷新 */
export function reloadBlocked(target: Pick<ReloadTarget, 'location'>): boolean {
  return holds > 0 || editedPath === target.location.pathname
}

function trackFormEdits(target: Pick<Window, 'addEventListener'> & Pick<ReloadTarget, 'location'>) {
  const mark = (event: Event) => {
    const field = event.target as Element | null
    if (field?.closest?.('form')) editedPath = target.location.pathname
  }
  target.addEventListener('input', mark, true)
  target.addEventListener('change', mark, true)
}

// ── 决定与执行 ──────────────────────────────────────────────────

/** 让路由库不再为这条错误自行刷新；会话存储不可用时改掉消息开头，路由就不会识别成缺块 */
function disarmRouterReload(target: ReloadTarget, error: Error) {
  const key = `${ROUTER_RELOAD_PREFIX}${error.message}`
  try {
    target.sessionStorage.setItem(key, '1')
    // 读不回来（读取被禁用）时路由读存储会另抛异常，同样改掉消息
    if (target.sessionStorage.getItem(key) !== '1') throw new Error('unreadable')
  } catch {
    try {
      Object.defineProperty(error, 'message', { value: `[reload skipped] ${error.message}` })
    } catch {}
  }
}

/** 按上面的条件刷新一次；刷新了返回 true，否则返回 false（调用方把原错误交回原有处理） */
export function reloadForChunkError(
  target: ReloadTarget,
  error: unknown,
  now = Date.now(),
): boolean {
  if (!isChunkLoadError(error)) return false
  disarmRouterReload(target, error)
  if (target.navigator.onLine === false || reloadBlocked(target)) return false
  try {
    const last = Number(target.sessionStorage.getItem(RELOAD_KEY))
    if (last && now - last < RELOAD_WINDOW_MS) return false
    target.sessionStorage.setItem(RELOAD_KEY, String(now))
  } catch {
    return false
  }
  target.location.reload()
  return true
}

/**
 * Vite 在动态分块（含其预加载依赖、启动分块）加载失败时派发 vite:preloadError，原错误在 event.payload。
 * 决定刷新时阻止报错继续抛出：此时那次导入以 undefined 完成，调用方需要容忍（见 client.tsx）。
 */
export function installChunkReload(target: ReloadTarget = window) {
  trackFormEdits(target)
  target.addEventListener('vite:preloadError', (event) => {
    if (reloadForChunkError(target, (event as Event & { payload?: unknown }).payload))
      event.preventDefault()
  })
}

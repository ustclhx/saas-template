// 发布后的短时间内，新版页面向另一个 Cloudflare 节点取脚本分块可能还是 404（新版资源尚未传到该节点），
// 页面停在不能交互的状态（xuanxue v0.1.62 发版实测约 40 秒）。分块加载失败时自动刷新一次；
// 会话存储记下刷新时间，RELOAD_WINDOW_MS 内不再刷，避免资源一直缺失时无限刷新。
export const RELOAD_KEY = 'chunk-reload:at'
export const RELOAD_WINDOW_MS = 5 * 60_000

type ReloadTarget = Pick<Window, 'addEventListener' | 'sessionStorage'> & {
  location: Pick<Location, 'reload'>
}

/** 刷新一次并返回 true；最近已刷过、或会话存储不可用（无法防止反复刷新）时返回 false */
export function reloadOnce(target: ReloadTarget, now = Date.now()): boolean {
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

/** Vite 在动态分块（含其预加载依赖）加载失败时派发 vite:preloadError；处理掉就不再抛给页面 */
export function installChunkReload(target: ReloadTarget = window) {
  target.addEventListener('vite:preloadError', (event) => {
    if (reloadOnce(target)) event.preventDefault()
  })
}

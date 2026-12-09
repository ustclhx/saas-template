import { getLocale, setLocale } from '../../paraglide-admin/runtime.js'
import type { AdminLocale } from './admin-locale.ts'

/**
 * 浏览器端采用服务端解析的后台语言（getAdminViewer 返回，与首屏渲染同一解析）。只设置运行时的当前语言，
 * 不写 Cookie：没有主动选择过的管理员，换了浏览器语言后后台跟着变。服务端渲染时语言取自请求存储，这里不处理。
 * 单独成文件：后台布局的 beforeLoad 在不拆分的路由代码里，只引运行时，不带上语言菜单等组件。
 */
export function applyAdminLocale(locale: AdminLocale): void {
  if (typeof window === 'undefined' || getLocale() === locale) return
  setLocale(locale, { reload: false })
}

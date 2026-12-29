import { isRedirect, redirect } from '@tanstack/react-router'
import { getLocale, type Locale, localizeHref } from '../../paraglide/runtime.js'
import { templateConfig } from '../../server/template-config.ts'

// 登录页地址的唯一写法。会话中间件（server/middleware.ts）在浏览器端也引用本模块，会进首页脚本：
// 不要在这里引用文案或其他功能模块，提示与登录后的去处在 session-end.ts、auth-client.ts。

/** 会话中间件给被封禁用户的登录页地址带的 `error`（server/middleware.ts）；登录页按同一个错误码显示封禁提示 */
export const BANNED_ERROR = 'USER_BANNED'

/** 按本页语言与多语言开关构造公开页地址，默认为登录页 */
export function loginHref(locale: Locale, href = '/login'): string {
  return templateConfig.i18n.enabled ? localizeHref(href, { locale }) : href
}

/** 登录后回到 `destination`（站内路径，可带查询串）的登录页地址，按语言加前缀；目标由登录页的 requestedDestination 校验 */
export function loginReturnHref(locale: Locale, destination: string): string {
  return loginHref(locale, `/login?redirect=${encodeURIComponent(destination)}`)
}

/** 登录后回到地址栏当前页同一节的登录页地址。回跳目标不收片段，编进去整条会作废；片段留在末尾，登录后由 signInCallbackURL 接回 */
export function currentPageLoginHref(locale: Locale): string {
  const { pathname, search, hash } = window.location
  return `${loginReturnHref(locale, `${pathname}${search}`)}${hash}`
}

/** 会话中间件转登录页的跳转：目标是登录页 */
export function isLoginRedirect(error: unknown): boolean {
  if (!isRedirect(error) || !error.options.href) return false
  return new URL(error.options.href, 'http://x').pathname.endsWith('/login')
}

/**
 * 站内跳转时 loader 收到的转登录页跳转，换成带地址栏当前页的（整页打开，与 redirectToLogin 相同）；此时地址栏已是要去的页面。
 * 封禁提示与其他错误原样返回；服务端渲染也会经过 withSession 的浏览器端那一段，原地址已由服务端带上，不改。
 */
export function withCurrentPage(error: unknown): unknown {
  if (typeof window === 'undefined' || !isRedirect(error) || !isLoginRedirect(error)) return error
  if (new URL(error.options.href ?? '', 'http://x').searchParams.has('error')) return error
  return redirect({
    href: currentPageLoginHref(getLocale()),
    reloadDocument: true,
    replace: true,
  })
}

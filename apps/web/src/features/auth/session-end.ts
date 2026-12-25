import { ACCOUNT_SWITCHED } from '@saas/auth/account-user'
import { isRedirect } from '@tanstack/react-router'
import { m } from '../../paraglide/messages.js'
import { getLocale, type Locale, localizeHref } from '../../paraglide/runtime.js'
import { templateConfig } from '../../server/template-config.ts'
import { requestedDestination, signInCallbackURL, signInDestination } from './auth-client.ts'

/** 会话中间件给被封禁用户的登录页地址带的 `error`（server/middleware.ts）；登录页按同一个错误码显示封禁提示 */
export const BANNED_ERROR = 'USER_BANNED'

/** 按本页语言与多语言开关构造公开页地址，默认为登录页 */
export function loginHref(locale: Locale, href = '/login'): string {
  return templateConfig.i18n.enabled ? localizeHref(href, { locale }) : href
}

/**
 * 第三方登录失败后回到的登录页：保留当前语言、合格的回跳目标与片段，重试成功后仍回到原处。
 * 不合格的目标不带。Better Auth 把 `error` 加在查询串里，片段留在末尾，与 redirectToLogin 的写法相同。
 * 魔法链接不用它：失败去处会写进邮件，只带语言（loginHref）。
 */
export function signInErrorURL(): string {
  const { search } = window.location
  const destination = requestedDestination(search)
  const hash = signInCallbackURL().slice(signInDestination(search).length)
  const query = destination === null ? '' : `?redirect=${encodeURIComponent(destination)}`
  return `${loginHref(getLocale())}${query}${hash}`
}

/** 会话中间件转登录页的跳转：目标是登录页 */
export function isLoginRedirect(error: unknown): boolean {
  if (!isRedirect(error) || !error.options.href) return false
  return new URL(error.options.href, 'http://x').pathname.endsWith('/login')
}

/** 会话失效时按本页语言整页转到登录页（登录后回到本页同一节），返回跳转前显示的提示 */
export function redirectToLogin(locale: Locale): string {
  // 回跳地址不收片段，编进去整条会作废；片段留在登录页地址末尾，登录后由 signInCallbackURL 接回
  const { pathname, search, hash } = window.location
  const login = loginHref(locale, `/login?redirect=${encodeURIComponent(`${pathname}${search}`)}`)
  window.location.assign(`${login}${hash}`)
  return m.account_errors_session_required({}, { locale })
}

/**
 * 按钮里直接调用写数据的 server function，又用 catch 显示「失败，请重试」时，先把错误交给这里：
 * 会话失效或封禁时服务端抛的是转登录页的跳转，路由只处理 loader 里的跳转，被 catch 接住后页面不会动。
 * - 会话失效：整页转到本页语言（`locale`）的登录页，登录后回到本页同一节，返回跳转前显示的提示；
 * - 封禁：留在本页，返回封禁提示；
 * - 另一标签页换了账号：留在本页，返回账号已切换的提示；
 * - 其他错误返回 null，由调用方显示自己的失败提示。
 * 调用处不能漏（session-end.scan.test.ts 检查）。
 */
export function sessionEndMessage(error: unknown, locale: Locale): string | null {
  if (error instanceof Error && error.message === ACCOUNT_SWITCHED)
    return m.account_errors_account_switched({}, { locale })
  if (!isRedirect(error) || !isLoginRedirect(error)) return null
  const target = new URL(error.options.href ?? '', window.location.origin)
  if (target.searchParams.get('error') === BANNED_ERROR)
    return m.account_errors_user_banned({}, { locale })
  return redirectToLogin(locale)
}

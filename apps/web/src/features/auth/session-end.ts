import { ACCOUNT_SWITCHED } from '@saas/auth/account-user'
import { isRedirect } from '@tanstack/react-router'
import { m } from '../../paraglide/messages.js'
import { getLocale, type Locale } from '../../paraglide/runtime.js'
import { BANNED_ERROR, isLoginRedirect, loginHref, loginReturnHref } from './login-href.ts'
import {
  invitationDestination,
  requestedDestination,
  signInCallbackURL,
  signInDestination,
} from './sign-in-destination.ts'

/**
 * 第三方登录失败后回到的登录页：保留当前语言、合格的回跳目标与片段，重试成功后仍回到原处。
 * 不合格的目标不带。Better Auth 把 `error` 加在查询串里，片段留在末尾，与 redirectToLogin 的写法相同。
 * 魔法链接不用它：失败去处会写进邮件，只带语言（loginHref）。
 */
export function signInErrorURL(): string {
  const { search } = window.location
  const destination = requestedDestination(search)
  const hash = signInCallbackURL().slice(signInDestination(search).length)
  const locale = getLocale()
  return `${destination === null ? loginHref(locale) : loginReturnHref(locale, destination)}${hash}`
}

/**
 * 验证邮箱、重置密码邮件里的回跳地址（结果页）：与本页同一种语言，从邀请来的带上邀请，办完后接着接受。
 * 只带合格的邀请（invitationDestination），其他登录后去处不进邮件。
 */
export function mailReturnURL(path: '/verify-email' | '/reset-password'): string {
  const invitation = invitationDestination(
    new URLSearchParams(window.location.search).get('redirect'),
  )
  const query = invitation ? `?redirect=${encodeURIComponent(invitation)}` : ''
  return loginHref(getLocale(), `${path}${query}`)
}

/** 会话失效时按本页语言整页转到登录页（登录后回到本页同一节），返回跳转前显示的提示 */
export function redirectToLogin(locale: Locale): string {
  // 回跳地址不收片段，编进去整条会作废；片段留在登录页地址末尾，登录后由 signInCallbackURL 接回
  const { pathname, search, hash } = window.location
  window.location.assign(`${loginReturnHref(locale, `${pathname}${search}`)}${hash}`)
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

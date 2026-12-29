import { ACCOUNT_USER_HEADER } from '@saas/auth/account-user'
import { createAuthClient } from 'better-auth/client'
import {
  emailOTPClient,
  inferAdditionalFields,
  magicLinkClient,
  organizationClient,
  twoFactorClient,
} from 'better-auth/client/plugins'
import { signInReturnPaths } from '../../plugins.sign-in.gen.ts'
import { templateConfig } from '../../server/template-config.ts'
import { forgetSignedIn } from '../i18n/home-locale.ts'
import { localePrefix } from '../i18n/locale-url.ts'

/**
 * 浏览器端的 Better Auth 客户端（接口挂在同源的 /api/auth/*）。
 * 关闭默认的 redirect 插件：登录接口的 `callbackURL` 同时用作验证邮件中的回跳地址（/verify-email），
 * 登录成功后由页面自己跳转到 /app，而不是跳到 callbackURL。
 */
function create(headers?: Record<string, string>) {
  return createAuthClient({
    basePath: '/api/auth',
    disableDefaultFetchPlugins: true,
    ...(headers && { fetchOptions: { headers } }),
    plugins: [
      organizationClient(),
      emailOTPClient(),
      magicLinkClient(),
      twoFactorClient(),
      inferAdditionalFields({
        user: {
          locale: { type: 'string', required: false },
          timezone: { type: 'string', required: false },
        },
      }),
    ],
  })
}

let client: ReturnType<typeof create> | undefined

/** 只在浏览器事件处理中调用（SSR 时不创建客户端） */
export function authClient() {
  client ??= create()
  return client
}

let accountClient: { userId: string; client: ReturnType<typeof create> } | undefined

/**
 * 帐户页等「写当前用户自己」的表单用这个客户端：每个请求带上页面加载时的用户 id，
 * 另一标签页换了账号时服务端返回 409 ACCOUNT_SWITCHED，不把修改写进新账号（@saas/auth/account-user）。
 * 帐户页的表单不直接用 authClient()（account-writes.scan.test.ts 检查）。
 */
export function accountAuthClient(userId: string) {
  if (accountClient?.userId !== userId)
    accountClient = { userId, client: create({ [ACCOUNT_USER_HEADER]: userId }) }
  return accountClient.client
}

const RENEWED_KEY = 'saas:session-renewed'
/** 续期检查间隔：Better Auth 的 updateAge 为 1 天，半天检查一次即可保证活跃用户每天续上 */
const RENEW_INTERVAL_MS = 12 * 60 * 60 * 1000

/**
 * 应用读会话走 requireFreshSession（直接查库、不写回），不会触发 Better Auth 的滚动续期。
 * 已登录页面挂载时按间隔调用一次 get-session（跳过 Cookie 缓存），由 Better Auth 在到达 updateAge 时
 * 延长数据库、KV 与浏览器 Cookie 的有效期。失败只是本次不续期，不影响页面。
 */
export function renewSession(now = Date.now()): void {
  let last = 0
  try {
    last = Number(window.localStorage.getItem(RENEWED_KEY)) || 0
  } catch {
    // 存储不可用时每次挂载都检查；get-session 未到 updateAge 时不写库
  }
  if (now - last < RENEW_INTERVAL_MS) return
  void authClient()
    .getSession({ query: { disableCookieCache: true } })
    .then(({ data }) => {
      if (!data) return
      try {
        window.localStorage.setItem(RENEWED_KEY, String(now))
      } catch {
        // 同上
      }
    })
    .catch(() => {})
}

/** 登录成功后的去处；/app 再重定向到当前空间（docs/04-auth-and-tenancy.md §3） */
export const AFTER_SIGN_IN_PATH = '/app'

const REDIRECT_ORIGIN = 'https://redirect.invalid'
const INVITATION_REDIRECT =
  /^\/accept-invitation\?id=[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** 路径段里百分号编码的分隔符与控制字符（与 Better Auth trusted-origins 一致，避免客户端放行后登录服务拒收） */
const ENCODED_AMBIGUOUS_PATH = /%2f|%5c|%0[0-9a-f]|%1[0-9a-f]|%7f/i

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true
  }
  return false
}

/**
 * 启用插件声明可在登录后回到的公开页（清单的 signInReturnPaths），可带已启用语言的前缀。
 * 用到时才读配置：本模块被很多页面引用，加载时读取会让与登录无关的页面也依赖这些配置。
 */
function isPluginReturnPath(pathname: string): boolean {
  if (signInReturnPaths.some((prefix) => pathname.startsWith(prefix))) return true
  const { i18n } = templateConfig
  return (
    i18n.enabled &&
    i18n.locales.some((locale) =>
      signInReturnPaths.some((prefix) => pathname.startsWith(`/${localePrefix(locale)}${prefix}`)),
    )
  )
}

/** 校验回跳路径：只允许 /account、/app、/app/... 与启用插件声明的公开页（可带查询串），拒绝协议、//、\、控制字符、编码分隔符与片段 */
export function safeAppDestination(redirect: string): string | null {
  if (!redirect.startsWith('/') || redirect.startsWith('//')) return null
  if (redirect.includes('\\') || redirect.includes('#') || hasControlChar(redirect)) return null
  const pathPart = redirect.split('?')[0] ?? ''
  if (ENCODED_AMBIGUOUS_PATH.test(pathPart)) return null
  let url: URL
  try {
    url = new URL(redirect, REDIRECT_ORIGIN)
  } catch {
    return null
  }
  if (url.origin !== REDIRECT_ORIGIN) return null
  if (ENCODED_AMBIGUOUS_PATH.test(url.pathname)) return null
  const { pathname } = url
  if (
    pathname !== '/account' &&
    pathname !== '/app' &&
    !pathname.startsWith('/app/') &&
    !isPluginReturnPath(pathname)
  )
    return null
  return `${url.pathname}${url.search}`
}

/** 登录页地址里合格的 `?redirect=`；没有或不合格时为 null */
export function requestedDestination(search: string): string | null {
  const redirect = new URLSearchParams(search).get('redirect')
  if (!redirect) return null
  if (INVITATION_REDIRECT.test(redirect)) return redirect
  return safeAppDestination(redirect)
}

/** Only these local destinations may be resumed after authentication. */
export function signInDestination(search: string): string {
  return requestedDestination(search) ?? AFTER_SIGN_IN_PATH
}

/** 回到应用区、帐户页或插件公开页时接回登录页地址末尾的片段（#…）；片段不放进 redirect 查询参数 */
export function signInCallbackURL() {
  const destination = signInDestination(window.location.search)
  const hash = window.location.hash ?? ''
  if (
    hash.length > 1 &&
    hash.startsWith('#') &&
    !hasControlChar(hash) &&
    !destination.startsWith('/accept-invitation?') &&
    !destination.includes('#')
  )
    return `${destination}${hash}`
  return destination
}

/**
 * 退出登录：调用 Better Auth，成功后清除客户端登录信号与首页语言标记（multilingual-seo 4.4，home-locale.ts）。
 * 所有退出入口都应经过这里，公开页才不会在退出后继续按旧登录状态跳转。
 * 退出失败（服务端会话没删掉）时仍是登录状态，登录信号与续期标记保持不变。
 */
export async function signOut() {
  const result = await authClient().signOut()
  if (result.error) return result
  forgetSignedIn()
  try {
    window.localStorage.removeItem(RENEWED_KEY)
  } catch {
    // 存储不可用
  }
  return result
}

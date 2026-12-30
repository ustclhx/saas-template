import { signInReturnPaths } from '../../plugins.sign-in.gen.ts'
import { templateConfig } from '../../server/template-config.ts'
import { localePrefix } from '../i18n/locale-url.ts'
import { optionalUuid } from '../routing/search.ts'

// 登录后的去处：单独成文件，不引用登录客户端（auth-client.ts）。会话失效的提示（session-end.ts）进首页脚本，
// 从登录客户端里取这几个函数会让每个访客多下载约 16 KB（scripts/check-home-bundle.mjs 检查）。

/** 登录成功后的去处；/app 再重定向到当前空间（docs/04-auth-and-tenancy.md §3） */
export const AFTER_SIGN_IN_PATH = '/app'

const REDIRECT_ORIGIN = 'https://redirect.invalid'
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
 * 公开页路径不带前缀与带各个已启用语言前缀的写法。
 * 用到时才读配置：本模块被很多页面引用，加载时读取会让与登录无关的页面也依赖这些配置。
 */
function languagePaths(path: string): string[] {
  const { i18n } = templateConfig
  return [
    path,
    ...(i18n.enabled ? i18n.locales.map((locale) => `/${localePrefix(locale)}${path}`) : []),
  ]
}

/** 启用插件声明可在登录后回到的公开页（清单的 signInReturnPaths），可带已启用语言的前缀 */
function isPluginReturnPath(pathname: string): boolean {
  return signInReturnPaths.some((prefix) =>
    languagePaths(prefix).some((path) => pathname.startsWith(path)),
  )
}

/**
 * 合格的空间邀请地址，否则为 null：只认「已启用的语言前缀 + /accept-invitation + ?id=编号」这一种写法，按原文逐字比较，
 * 不解码也不规范化，所以别的参数、片段、编码写法与站外地址都不合格。编号规则与邀请页的 requiredUuid 相同。
 * 登录、注册、验证邮箱几页之间用它把邀请接力带下去，保留邀请链接的语言。
 */
export function invitationDestination(redirect: string | null | undefined): string | null {
  if (!redirect) return null
  const marker = '/accept-invitation?id='
  const at = redirect.indexOf(marker)
  if (at < 0 || !optionalUuid(redirect.slice(at + marker.length))) return null
  return languagePaths(marker).includes(redirect.slice(0, at + marker.length)) ? redirect : null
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
  return invitationDestination(redirect) ?? safeAppDestination(redirect)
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
    !invitationDestination(destination) &&
    !destination.includes('#')
  )
    return `${destination}${hash}`
  return destination
}

import type { OAuthProvider, TemplateConfig } from '@saas/config'
import { isPrerenderedAuthPage, type PrerenderRules } from '../marketing/prerender.ts'

/** 认证页面需要的公开配置：启用了哪些登录方式、Turnstile site key。不含任何密钥。 */
export interface AuthUiOptions {
  readonly emailPassword: boolean
  readonly emailOtp: boolean
  readonly magicLink: boolean
  /**
   * 动态页：已启用且配置了凭据的 OAuth 提供方（与 @saas/auth 注册 socialProviders 的条件一致）。
   * 预渲染页：模板配置启用的全部提供方，发布前由 scripts/deploy/deploy-web.mjs 核对主 Worker 上有对应的密钥。
   */
  readonly oauth: readonly OAuthProvider[]
  /** `auth.turnstile=false` 时为 `null`，页面不渲染小组件、请求不带令牌 */
  readonly turnstileSiteKey: string | null
  /** 动态页由服务端从 Cookie 读到的上次登录方式；预渲染页没有这一项，由浏览器读（visitor-hints.ts） */
  readonly lastMethod?: LastLoginMethod | null
}

/** 上次成功登录使用的方式（Better Auth lastLoginMethod 插件写入的 Cookie 值，只含方式名） */
export type LastLoginMethod = 'email' | 'email-otp' | 'magic-link' | OAuthProvider

/** Better Auth lastLoginMethod 插件的默认 Cookie 名；不带 __Secure- 前缀 */
export const LAST_LOGIN_METHOD_COOKIE = 'better-auth.last_used_login_method'

/** 只接受已知方式名；Cookie 可被用户改写，未知值按无记录处理 */
export function parseLastLoginMethod(cookieHeader: string | null): LastLoginMethod | null {
  if (!cookieHeader) return null
  for (const part of cookieHeader.split(';')) {
    const [name, ...rest] = part.trim().split('=')
    if (name !== LAST_LOGIN_METHOD_COOKIE) continue
    // 允许的方式名都不需要解码；不解码也避免畸形 % 序列抛错让登录页失败
    const value = rest.join('=')
    return ['email', 'email-otp', 'magic-link', 'google', 'github'].includes(value)
      ? (value as LastLoginMethod)
      : null
  }
  return null
}

export interface AuthUiEnv {
  readonly TURNSTILE_SITE_KEY?: string | undefined
  readonly GOOGLE_CLIENT_ID?: string | undefined
  readonly GOOGLE_CLIENT_SECRET?: string | undefined
  readonly GITHUB_CLIENT_ID?: string | undefined
  readonly GITHUB_CLIENT_SECRET?: string | undefined
}

/** 各提供方的凭据变量名；scripts/deploy/oauth-secrets.mjs 按同样的名称核对，由其测试保证一致 */
export const OAUTH_CREDENTIALS = {
  google: ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'],
  github: ['GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET'],
} as const satisfies Record<OAuthProvider, readonly (keyof AuthUiEnv)[]>

/**
 * 按模板配置决定登录页显示哪些入口（specs/user-auth「可配置的登录方式」：未开启的方式在界面上隐藏）。
 */
export function authUiOptions(config: TemplateConfig, env: AuthUiEnv): AuthUiOptions {
  const { auth } = config
  return {
    emailPassword: auth.emailPassword,
    emailOtp: auth.emailOtp,
    magicLink: auth.magicLink,
    oauth: auth.oauth.filter((provider) =>
      OAUTH_CREDENTIALS[provider].every((key) => Boolean(env[key])),
    ),
    turnstileSiteKey: auth.turnstile ? (env.TURNSTILE_SITE_KEY ?? null) : null,
  }
}

/**
 * 预渲染页写进静态 HTML 的部分：构建环境只有示例凭据，按钮只看模板配置，不看凭据；只取公开的 site key。
 * 不含任何与访客、地址有关的内容。
 */
function prerenderedAuthUiOptions(
  config: TemplateConfig,
  { TURNSTILE_SITE_KEY }: Pick<AuthUiEnv, 'TURNSTILE_SITE_KEY'>,
): AuthUiOptions {
  return {
    ...authUiOptions(config, { TURNSTILE_SITE_KEY }),
    oauth: config.auth.oauth,
  }
}

/**
 * 某个登录类页面的 loader 数据；`path` 是访客看到的完整路径。`rules` 为本目标的预渲染规则，不预渲染登录类页面的目标传 null。
 * 清单里的预渲染页不看凭据与 Cookie：静态页对所有访客相同，从站内链接进入时也返回同样的内容。
 * 其余页面由服务端读「上次登录方式」Cookie，首屏即可标出，避免水合后闪动。
 */
export function pageAuthUiOptions(
  config: TemplateConfig,
  env: AuthUiEnv,
  request: { readonly path: string; readonly cookie: string | null },
  rules: PrerenderRules | null | undefined,
): AuthUiOptions {
  const { i18n } = config
  const locales = i18n.enabled ? i18n.locales : [i18n.defaultLocale]
  if (rules && isPrerenderedAuthPage(request.path, locales, i18n.defaultLocale, config, rules))
    return prerenderedAuthUiOptions(config, env)
  return { ...authUiOptions(config, env), lastMethod: parseLastLoginMethod(request.cookie) }
}

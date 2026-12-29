import type { RateLimiter } from '@saas/platform'
import { AppError, isPublicAppError } from '@saas/shared'
import { log } from '@saas/shared/log'
import type { BetterAuthPlugin } from 'better-auth'
import { APIError, createAuthMiddleware } from 'better-auth/api'
import type { AccountCheckContext } from './account-user-guard.ts'
import type { TurnstileAction } from './turnstile-actions.ts'

/**
 * 认证入口防刷（specs/user-auth「认证入口防刷」，docs/04-auth-and-tenancy.md §1）：
 * 注册、登录、发送验证码 / 魔法链接、找回密码在执行前依次检查
 * 1. `auth` 策略按 IP 限流；2. Turnstile 令牌（启用时）；3. `auth` 策略按邮箱限流。
 * Turnstile 令牌被拒（含动作名与接口不符）返回 403 `TURNSTILE_FAILED`，校验服务不可用返回 503 `TURNSTILE_UNAVAILABLE`，两者都不放行。
 * 验证邮箱与重置密码的消费接口只检查同一组 IP / 邮箱额度，不要求 Turnstile。
 * 任一不通过即返回错误，接口本身不执行，因此不会创建用户或发送邮件。
 * 只拦截经 `auth.handler` 进入的 HTTP 请求；服务端直接调用 `auth.api.*` 视为可信调用。
 *
 * 每个键的次数是全局精确的（@saas/platform 的 RateLimiter）；计数服务出错或超时返回 503，不放行。
 */

/**
 * 登录第二步（`auth.twoFactor`）：密码通过后还没有会话，凭 Better Auth 签发的第二步 Cookie 提交验证器或备用码。
 * 只有这两个接口可以不带会话调用；`/two-factor/*` 的其余接口都要求已登录。
 * 已登录用户在「个人资料与安全」开启两步验证时也会调用 verify-totp。
 */
export const TWO_FACTOR_SIGN_IN_PATHS = [
  '/two-factor/verify-totp',
  '/two-factor/verify-backup-code',
] as const

/** 受保护的接口路径（Better Auth 端点路径，不含 basePath） */
export const PROTECTED_AUTH_PATHS = [
  // 注册
  '/sign-up/email',
  // 登录（魔法链接的发送接口也是登录入口）
  '/sign-in/email',
  '/sign-in/email-otp',
  '/sign-in/magic-link',
  // 登录第二步；带有效签名会话 Cookie 的请求（已登录用户开启两步验证）不要求 Turnstile
  ...TWO_FACTOR_SIGN_IN_PATHS,
  // 发送验证码
  '/email-otp/send-verification-otp',
  // 找回密码
  '/request-password-reset',
  '/forget-password/email-otp',
  '/email-otp/request-password-reset',
  // 主动发起邮箱验证（账号设置、领取注册赠送积分，email-verification.ts）：同样发邮件，一并限流；
  // 带有效签名会话 Cookie 的请求（已登录用户）不要求 Turnstile
  '/send-verification-email',
] as const

/**
 * 每个受保护接口期望的 Turnstile 动作名，与前端 useTurnstile 的第二个参数一一对应
 * （update-turnstile-action design D3）。没有匿名前端入口的接口也给出动作名：拿别的入口的令牌调用它会被拒绝。
 */
export const AUTH_TURNSTILE_ACTIONS = {
  '/sign-up/email': 'sign-up',
  '/sign-in/email': 'sign-in',
  '/sign-in/email-otp': 'sign-in-otp',
  '/sign-in/magic-link': 'magic-link',
  '/two-factor/verify-totp': 'two-factor',
  '/two-factor/verify-backup-code': 'two-factor',
  '/email-otp/send-verification-otp': 'send-otp',
  '/request-password-reset': 'reset-password',
  '/forget-password/email-otp': 'reset-password',
  '/email-otp/request-password-reset': 'reset-password',
  '/send-verification-email': 'verify-email',
} as const satisfies Record<(typeof PROTECTED_AUTH_PATHS)[number], TurnstileAction>

/** 消费凭据时复用发信入口的额度；已受保护的登录路径保留原 Turnstile 行为。 */
export const RATE_LIMIT_ONLY_AUTH_PATHS = [
  '/email-otp/verify-email',
  '/email-otp/reset-password',
  '/reset-password',
  '/sign-in/email-otp',
] as const

/** 已登录用户调用时免 Turnstile 的接口 */
const TURNSTILE_OPTIONAL_WITH_SESSION = new Set<string>([
  '/send-verification-email',
  ...TWO_FACTOR_SIGN_IN_PATHS,
])

export const TURNSTILE_TOKEN_HEADER = 'x-turnstile-token'
export const TURNSTILE_SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify'

export interface AuthProtectionOptions {
  /** 认证限流；未提供时仅用于无能力的单元测试。 */
  readonly rateLimiter?: RateLimiter | undefined
  /** Turnstile secret；`null` 表示模板配置关闭了 Turnstile */
  readonly turnstileSecret: string | null
  /** 可信运行时入口解析的本请求 IP；业务不读取转发头。 */
  readonly clientIp?: string | null | undefined
  /** 仅测试注入 siteverify 超时；业务调用方不传 */
  readonly turnstileTimeoutMs?: number | undefined
  /**
   * 人机验证之前核对带 ACCOUNT_USER_HEADER 的请求（account-user-guard.ts）：
   * 已打开的帐户页发验证邮件时浏览器没有 Turnstile 令牌，若会话已失效、封禁或换号，
   * 必须报各自的错误码而不是 TURNSTILE_FAILED。只拒绝不放行，不带头的请求与 IP 限流顺序不变。
   */
  readonly checkAccountUser?: ((ctx: AccountCheckContext) => Promise<void>) | undefined
}

const encoder = new TextEncoder()

/** 限流键中的邮箱用 SHA-256 摘要，不把明文邮箱交给限流服务 */
async function emailKey(email: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(email.trim().toLowerCase()))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

function tooManyRequests(): never {
  throw APIError.from('TOO_MANY_REQUESTS', {
    code: 'RATE_LIMITED',
    message: 'Too many requests, please try again later',
  })
}

/**
 * siteverify 的等待上限（design D1）：同一个 signal 覆盖请求与读取响应体。
 * 官方文档要求设置合理超时但未给出数值；8 s 保住实测 7.6 s 的成功长尾，整条请求约 8.5 s 内返回。
 */
export const TURNSTILE_SITEVERIFY_TIMEOUT_MS = 8_000
/** 官方 Token characteristics：令牌最长 2048 字符；超长令牌完全由调用方控制，直接拒绝。 */
const TURNSTILE_TOKEN_MAX_LENGTH = 2048
/**
 * Cloudflare 官方「始终通过」测试 secret。它的成功响应不含 `action`（官方 Testing 文档，2026-12-03 核对并实测），
 * 只有在用这个 secret、且响应确实没有 `action` 时才不核对动作名（update-turnstile-action design D2）。
 */
export const TURNSTILE_TEST_PASS_SECRET = '1x0000000000000000000000000000000AA'
/** 我方密钥缺失或无效：攻击者无法触发，按不可用处理并记 error（design D2 方案 B）。 */
const MISCONFIGURED_CODES = new Set(['missing-input-secret', 'invalid-input-secret'])

/** 调用入口，只用于日志的 `source` 字段 */
export type TurnstileSource = 'auth' | 'growth' | 'studio-report'
export type TurnstileUnavailableReason =
  | 'timeout'
  | 'network'
  | 'http_status'
  | 'invalid_response'
  | 'internal_error'

/** design D2：只有 `passed` 放行；其余一律拒绝（fail closed）。 */
export type TurnstileResult =
  | { readonly outcome: 'passed' }
  | { readonly outcome: 'rejected' }
  | { readonly outcome: 'unavailable'; readonly reason: TurnstileUnavailableReason }
  | { readonly outcome: 'misconfigured' }

export interface CheckTurnstileOptions {
  readonly source: TurnstileSource
  /** 本入口期望的动作名，须与前端 useTurnstile 传入的一致；siteverify 返回的 `action` 不同即 `rejected` */
  readonly expectedAction: TurnstileAction
  /** 仅测试注入；业务调用方不传，使用全局 fetch */
  readonly fetch?: typeof fetch | undefined
  /** 仅测试注入；业务调用方不传，使用 TURNSTILE_SITEVERIFY_TIMEOUT_MS */
  readonly timeoutMs?: number | undefined
}

/**
 * 调用 Turnstile siteverify 并分类（design D2）：
 * - `passed`：HTTP 2xx、`success === true` 且 `action` 等于 `expectedAction`，这是唯一放行的分支；
 *   仅官方始终通过的测试 secret 在响应不含 `action` 时免核对（design D2）；
 * - `misconfigured`：error-codes 含我方密钥错误（优先级最高）；
 * - `unavailable`：超时、网络异常、非 2xx、响应不是 JSON 或 `success` 不是布尔值、`internal-error`；
 * - `rejected`：其余 `success: false`（含未知错误码）、动作名不符或缺失，以及令牌缺失、为空或超长（不调用 siteverify）。
 *   动作名不符不记日志（与令牌被拒相同）。
 * 日志只记入口、分类原因、HTTP 状态、耗时、异常类名与密钥错误码，不记令牌、secret、IP 或异常 message。
 */
export async function checkTurnstile(
  secret: string,
  token: string | null | undefined,
  remoteIp: string | null,
  options: CheckTurnstileOptions,
): Promise<TurnstileResult> {
  if (!token || token.length > TURNSTILE_TOKEN_MAX_LENGTH) return { outcome: 'rejected' }
  const { source } = options
  const body = new FormData()
  body.set('secret', secret)
  body.set('response', token)
  if (remoteIp) body.set('remoteip', remoteIp)
  const signal = AbortSignal.timeout(options.timeoutMs ?? TURNSTILE_SITEVERIFY_TIMEOUT_MS)
  const started = Date.now()
  const unavailable = (
    reason: TurnstileUnavailableReason,
    fields: { httpStatus?: number; errorName?: string } = {},
  ): TurnstileResult => {
    log.warn('turnstile.siteverify.unavailable', {
      source,
      reason,
      ...fields,
      durationMs: Date.now() - started,
    })
    return { outcome: 'unavailable', reason }
  }

  let res: Response
  try {
    res = await (options.fetch ?? fetch)(TURNSTILE_SITEVERIFY_URL, {
      method: 'POST',
      body,
      signal,
    })
  } catch (error) {
    return unavailable(signal.aborted ? 'timeout' : 'network', { errorName: errorName(error) })
  }
  if (!res.ok) {
    // 释放连接；响应体内容不读取也不记录
    await res.body?.cancel().catch(() => {})
    return unavailable('http_status', { httpStatus: res.status })
  }
  let result: unknown
  try {
    result = await res.json()
  } catch (error) {
    if (signal.aborted) return unavailable('timeout', { errorName: errorName(error) })
    return unavailable(error instanceof SyntaxError ? 'invalid_response' : 'network', {
      httpStatus: res.status,
      errorName: errorName(error),
    })
  }
  const success = (result as { success?: unknown } | null)?.success
  if (typeof success !== 'boolean')
    return unavailable('invalid_response', { httpStatus: res.status })
  if (success) {
    const action = (result as { action?: unknown }).action
    // 先确认是字符串：沿用旧签名、未传 expectedAction 的 JS 调用方不能因 undefined === undefined 放行
    if (typeof action === 'string' && action === options.expectedAction)
      return { outcome: 'passed' }
    if (action === undefined && secret === TURNSTILE_TEST_PASS_SECRET) return { outcome: 'passed' }
    return { outcome: 'rejected' }
  }

  const rawCodes = (result as { 'error-codes'?: unknown })['error-codes']
  const codes = Array.isArray(rawCodes)
    ? rawCodes.filter((code): code is string => typeof code === 'string')
    : []
  const misconfigured = codes.filter((code) => MISCONFIGURED_CODES.has(code))
  if (misconfigured.length > 0) {
    log.error('turnstile.siteverify.misconfigured', { source, errorCodes: misconfigured })
    return { outcome: 'misconfigured' }
  }
  if (codes.includes('internal-error'))
    return unavailable('internal_error', { httpStatus: res.status })
  return { outcome: 'rejected' }
}

/** 只记异常类名：message 可能带上游 URL 或返回内容 */
function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error
}

export interface RequireTurnstileOptions extends CheckTurnstileOptions {
  /** 仅测试注入，替换 checkTurnstile */
  readonly check?: typeof checkTurnstile | undefined
}

/**
 * 在 checkTurnstile 的基础上，非 `passed` 时抛出 AppError（design D2 / D3）：
 * 令牌被拒 → 403 `TURNSTILE_FAILED`；服务不可用或我方密钥错误 → 503 `TURNSTILE_UNAVAILABLE`。
 * 响应体只有 code 与 message，不带 Cloudflare 的 error-codes，因此无法借此探测令牌状态。
 */
export async function requireTurnstile(
  secret: string,
  token: string | null | undefined,
  remoteIp: string | null,
  options: RequireTurnstileOptions,
): Promise<void> {
  const { check = checkTurnstile, ...checkOptions } = options
  const result = await check(secret, token, remoteIp, checkOptions)
  if (result.outcome === 'passed') return
  if (result.outcome === 'rejected') throw turnstileFailed()
  throw new AppError(
    'TURNSTILE_UNAVAILABLE',
    'Human verification is temporarily unavailable. Please try again later.',
    { status: 503 },
  )
}

/** 403 `TURNSTILE_FAILED`：调用方在不调用 siteverify 的前置条件不满足时也用它 */
export function turnstileFailed(): AppError {
  return new AppError('TURNSTILE_FAILED', 'Human verification failed', { status: 403 })
}

export function authProtection(options: AuthProtectionOptions) {
  const actionByPath = new Map<string, TurnstileAction>(Object.entries(AUTH_TURNSTILE_ACTIONS))
  const paths = new Set<string>([...PROTECTED_AUTH_PATHS, ...RATE_LIMIT_ONLY_AUTH_PATHS])
  const { rateLimiter, turnstileSecret } = options
  const ip = options.clientIp ?? 'unknown'
  async function allow(key: string): Promise<boolean> {
    if (!rateLimiter) return true
    try {
      return (await rateLimiter.limit('auth', key)).success
    } catch (error) {
      if (!isPublicAppError(error) || error.status !== 503) throw error
      throw APIError.from('SERVICE_UNAVAILABLE', { code: error.code, message: error.message })
    }
  }
  return {
    id: 'auth-protection',
    hooks: {
      before: [
        {
          matcher: (ctx) => ctx.request !== undefined && paths.has(ctx.path ?? ''),
          handler: createAuthMiddleware(async (ctx) => {
            const headers = ctx.request?.headers ?? new Headers()

            if (!(await allow(`auth:ip:${ip}`))) {
              tooManyRequests()
            }

            if (ctx.path === '/send-verification-email') {
              await options.checkAccountUser?.(ctx)
            }

            const signedIn =
              TURNSTILE_OPTIONAL_WITH_SESSION.has(ctx.path ?? '') &&
              Boolean(
                await ctx.getSignedCookie(
                  ctx.context.authCookies.sessionToken.name,
                  ctx.context.secret,
                ),
              )
            const expectedAction = actionByPath.get(ctx.path ?? '')
            if (expectedAction !== undefined && turnstileSecret !== null && !signedIn) {
              try {
                await requireTurnstile(
                  turnstileSecret,
                  headers.get(TURNSTILE_TOKEN_HEADER),
                  ip === 'unknown' ? null : ip,
                  { source: 'auth', expectedAction, timeoutMs: options.turnstileTimeoutMs },
                )
              } catch (error) {
                // 与 allow() 处理限流 503 相同：AppError 转为 Better Auth 的 APIError，code 与 message 不变
                if (!isPublicAppError(error)) throw error
                throw APIError.from(error.status === 503 ? 'SERVICE_UNAVAILABLE' : 'FORBIDDEN', {
                  code: error.code,
                  message: error.message,
                })
              }
            }

            const email = (ctx.body as { email?: unknown } | undefined)?.email
            if (
              rateLimiter &&
              typeof email === 'string' &&
              email !== '' &&
              !(await allow(`auth:email:${await emailKey(email)}`))
            ) {
              tooManyRequests()
            }
          }),
        },
      ],
    },
  } satisfies BetterAuthPlugin
}

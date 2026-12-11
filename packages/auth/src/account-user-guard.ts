import type { Database } from '@saas/db'
import { AppError } from '@saas/shared'
import type { BetterAuthPlugin } from 'better-auth'
import { APIError, createAuthMiddleware } from 'better-auth/api'
import { ACCOUNT_SWITCHED, ACCOUNT_USER_HEADER } from './account-user.ts'
import { checkSessionInDatabase, SESSION_REQUIRED, USER_BANNED } from './fresh-session.ts'

const SWITCHED_MESSAGE = 'Signed in as a different account; reload the page'

/** server function 用：页面加载时的用户与当前会话用户不一致时抛 409 ACCOUNT_SWITCHED */
export function assertAccountUser(sessionUserId: string, accountUserId: string): void {
  if (sessionUserId !== accountUserId)
    throw new AppError(ACCOUNT_SWITCHED, SWITCHED_MESSAGE, { status: 409 })
}

/** accountUserCheck 用到的端点上下文（Better Auth before 钩子的 ctx 满足） */
export interface AccountCheckContext {
  readonly request?: Request | undefined
  readonly headers?: Headers | undefined
  readonly getSignedCookie: (name: string, secret: string) => Promise<string | null | false>
  readonly context: {
    readonly secret: string
    readonly authCookies: { readonly sessionToken: { readonly name: string } }
  }
}

/**
 * 带 ACCOUNT_USER_HEADER 的请求按数据库核对会话，不通过时抛错；不带请求头时不做任何事。
 * accountUserGuard 与人机验证之前的核对（protection.ts）共用；传入同一 `verified` 集合时，
 * 同一次 HTTP 请求已通过前置核对的不再重复查库。
 */
export function accountUserCheck(db: Database, verified?: WeakSet<Request>) {
  return async (ctx: AccountCheckContext): Promise<void> => {
    const expected = ctx.headers?.get(ACCOUNT_USER_HEADER)
    if (expected == null) return
    if (ctx.request && verified?.has(ctx.request)) return
    const token = await ctx.getSignedCookie(
      ctx.context.authCookies.sessionToken.name,
      ctx.context.secret,
    )
    const check = token ? await checkSessionInDatabase(db, token) : null
    if (check?.ok !== true) {
      if (check?.code === USER_BANNED)
        throw APIError.from('FORBIDDEN', {
          code: USER_BANNED,
          message: 'Account suspended',
        })
      throw APIError.from('UNAUTHORIZED', {
        code: SESSION_REQUIRED,
        message: 'Sign in required',
      })
    }
    if (check.value.user.id !== expected)
      throw APIError.from('CONFLICT', { code: ACCOUNT_SWITCHED, message: SWITCHED_MESSAGE })
    if (ctx.request) verified?.add(ctx.request)
  }
}

/**
 * 带 ACCOUNT_USER_HEADER 的 Better Auth 请求（改资料、改密码、两步验证、发验证邮件等）必须通过实时核对：
 * 按签名 Cookie 里的会话直接查库（不认签名缓存与 KV），未登录或会话已失效 401 SESSION_REQUIRED，
 * 封禁 403 USER_BANNED，与请求头的账号不一致 409 ACCOUNT_SWITCHED；接口本身不执行。
 * 不带请求头的请求（其他页面、API 客户端）按各接口原有的会话规则处理。
 */
export function accountUserGuard(db: Database, verified?: WeakSet<Request>) {
  const check = accountUserCheck(db, verified)
  return {
    id: 'account-user-guard',
    hooks: {
      before: [
        {
          matcher: (ctx) => ctx.headers?.has(ACCOUNT_USER_HEADER) === true,
          handler: createAuthMiddleware((ctx) => check(ctx)),
        },
      ],
    },
  } satisfies BetterAuthPlugin
}

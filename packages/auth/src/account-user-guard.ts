import type { Database } from '@saas/db'
import { AppError } from '@saas/shared'
import type { BetterAuthPlugin } from 'better-auth'
import { APIError, createAuthMiddleware } from 'better-auth/api'
import { ACCOUNT_SWITCHED, ACCOUNT_USER_HEADER } from './account-user.ts'
import { checkSessionInDatabase } from './fresh-session.ts'

const SWITCHED_MESSAGE = 'Signed in as a different account; reload the page'

/** server function 用：页面加载时的用户与当前会话用户不一致时抛 409 ACCOUNT_SWITCHED */
export function assertAccountUser(sessionUserId: string, accountUserId: string): void {
  if (sessionUserId !== accountUserId)
    throw new AppError(ACCOUNT_SWITCHED, SWITCHED_MESSAGE, { status: 409 })
}

/**
 * 带 ACCOUNT_USER_HEADER 的 Better Auth 请求（改资料、改密码、两步验证、发验证邮件等）：
 * 按签名 Cookie 里的会话直接查库，用户与请求头不一致时 409 拒绝，接口本身不执行。
 * 没有会话时放行，由接口自己按未登录处理；不带请求头的请求（其他页面、API 客户端）不受影响。
 */
export function accountUserGuard(db: Database) {
  return {
    id: 'account-user-guard',
    hooks: {
      before: [
        {
          matcher: (ctx) => ctx.headers?.has(ACCOUNT_USER_HEADER) === true,
          handler: createAuthMiddleware(async (ctx) => {
            const expected = ctx.headers?.get(ACCOUNT_USER_HEADER)
            const token = await ctx.getSignedCookie(
              ctx.context.authCookies.sessionToken.name,
              ctx.context.secret,
            )
            if (!token || !expected) return
            const check = await checkSessionInDatabase(db, token)
            if (check.ok && check.value.user.id !== expected)
              throw APIError.from('CONFLICT', { code: ACCOUNT_SWITCHED, message: SWITCHED_MESSAGE })
          }),
        },
      ],
    },
  } satisfies BetterAuthPlugin
}

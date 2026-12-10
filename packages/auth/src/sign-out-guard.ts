import type { Database } from '@saas/db'
import * as schema from '@saas/db/schema'
import { log } from '@saas/shared/log'
import type { BetterAuthPlugin } from 'better-auth'
import { APIError, createAuthMiddleware } from 'better-auth/api'
import { eq } from 'drizzle-orm'

export const SIGN_OUT_FAILED = 'SIGN_OUT_FAILED'

/**
 * 退出登录一定删掉数据库会话，删不掉就返回失败。
 * Better Auth 的 /sign-out（better-auth dist/api/routes/sign-out.mjs）把 internalAdapter.deleteSession 包在
 * try/catch 里只记日志，之后照常清 Cookie 并返回成功；而 deleteSession（dist/db/internal-adapter.mjs）在删库前
 * 先读 KV 里的会话副本与设备列表，读失败就抛错、跳过删库。结果是浏览器以为已退出，复制出去的会话 Cookie 仍有效。
 *
 * 这里在 /sign-out 之后按签名 Cookie 里的会话 token 直接删库（已删时是空操作）。删除失败时返回 500，
 * 并去掉本次响应里清 Cookie 的 Set-Cookie：浏览器保持登录，前端显示退出失败，再点一次会重新删除。
 * 留在 KV 里的会话副本由 session.ts 的数据库确认拒绝。
 */
export function signOutGuard(db: Database) {
  return {
    id: 'sign-out-guard',
    hooks: {
      after: [
        {
          matcher: (ctx) => ctx.path === '/sign-out',
          handler: createAuthMiddleware(async (ctx) => {
            if (ctx.context.returned instanceof APIError) return
            const token = await ctx.getSignedCookie(
              ctx.context.authCookies.sessionToken.name,
              ctx.context.secret,
            )
            if (!token) return
            try {
              await db.delete(schema.session).where(eq(schema.session.token, token))
            } catch (error) {
              log.error('auth.sign_out_session_delete_failed', { error })
              ctx.context.responseHeaders?.delete('set-cookie')
              throw APIError.from('INTERNAL_SERVER_ERROR', {
                code: SIGN_OUT_FAILED,
                message: 'Could not end the session',
              })
            }
          }),
        },
      ],
    },
  } satisfies BetterAuthPlugin
}

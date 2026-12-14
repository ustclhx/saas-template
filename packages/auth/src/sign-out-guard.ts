import type { Database } from '@saas/db'
import * as schema from '@saas/db/schema'
import { log } from '@saas/shared/log'
import type { BetterAuthPlugin } from 'better-auth'
import { APIError, createAuthMiddleware } from 'better-auth/api'
import { deleteSessionCookie } from 'better-auth/cookies'
import { eq } from 'drizzle-orm'
import { safeErrorSummary } from './safe-error.ts'

export const SIGN_OUT_FAILED = 'SIGN_OUT_FAILED'

/**
 * 退出登录以一次数据库删除为准，代替 Better Auth 自带的 /sign-out 处理。
 * Better Auth 1.7.7 的 /sign-out（dist/api/routes/sign-out.mjs:42–54）把读会话和 internalAdapter.deleteSession
 * 都包在 try/catch 里只记日志（带原异常，含 SQL 参数），之后照常清 Cookie 返回成功；而 deleteSession
 * （dist/db/internal-adapter.mjs:451–484）删库前先读 KV 里的会话副本与设备列表，读失败就抛错、跳过删库。
 *
 * 这里在 Better Auth 处理之前：
 * 1. 按签名 Cookie 里的会话令牌删数据库会话（权威撤销）。失败返回 500 SIGN_OUT_FAILED、不清 Cookie，
 *    浏览器保持登录，前端提示退出失败，再点一次重新删除；
 * 2. 删除 KV 会话副本，失败只记日志（留下的副本由 session.ts 的数据库确认拒绝，随 TTL 过期）；
 * 3. 清会话 Cookie 并返回成功，不再进入 Better Auth 的处理。
 * 设备列表 `active-sessions-<用户>` 不改：按它枚举会话的接口已关闭（auth.ts 的 disabledPaths），残留条目随 TTL 过期。
 * Better Auth 的 /sign-out 还会为支持 RP-initiated logout 的 OAuth 提供方生成登出地址；模板的 Google / GitHub
 * 不支持（没有 createEndSessionURL），接入支持的提供方时要在这里补上。
 * 日志只记固定错误类型和数据库错误码（@saas/shared 的 safeErrorSummary），不带原异常。
 */
export function signOutGuard(db: Database) {
  return {
    id: 'sign-out-guard',
    hooks: {
      before: [
        {
          matcher: (ctx) => ctx.path === '/sign-out',
          handler: createAuthMiddleware(async (ctx) => {
            const token = await ctx.getSignedCookie(
              ctx.context.authCookies.sessionToken.name,
              ctx.context.secret,
            )
            if (token) {
              try {
                await db.delete(schema.session).where(eq(schema.session.token, token))
              } catch (error) {
                log.error('auth.sign_out_session_delete_failed', safeErrorSummary(error))
                throw APIError.from('INTERNAL_SERVER_ERROR', {
                  code: SIGN_OUT_FAILED,
                  message: 'Could not end the session',
                })
              }
              try {
                await ctx.context.secondaryStorage?.delete(token)
              } catch (error) {
                log.error('auth.sign_out_cache_cleanup_failed', safeErrorSummary(error))
              }
            }
            deleteSessionCookie(ctx)
            return ctx.json({ success: true })
          }),
        },
      ],
    },
  } satisfies BetterAuthPlugin
}

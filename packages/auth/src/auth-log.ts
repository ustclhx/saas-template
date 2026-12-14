import { safeErrorSummary } from '@saas/shared'
import { log } from '@saas/shared/log'
import type { BetterAuthOptions } from 'better-auth'

/**
 * Better Auth 的日志与接口异常只记固定错误类别：库内日志的消息会拼入原始异常 message（如数据库表缺失时），
 * 附带的异常是 Drizzle 查询异常时 message 里有 SQL 参数（收件地址、明文验证码、会话令牌）。
 * 请求 ID 等标识由结构化日志的上下文自动带上（@saas/shared/log）。
 */
export const authLogger: NonNullable<BetterAuthOptions['logger']> = {
  log: (level, _message, ...args) => {
    const error = args.find((arg) => arg instanceof Error)
    log[level === 'error' ? 'error' : level === 'warn' ? 'warn' : 'info'](
      'auth.library_log',
      error ? errorFields(error) : {},
    )
  },
}

/**
 * 接口未捕获异常的处理。Better Auth 1.7.7 的默认处理会先把原始异常交给库日志，随后 better-call 的路由
 * 还会 `console.error('# SERVER_ERROR: ', error)` 原样输出（better-call dist/router.mjs）；只有开启
 * `onAPIError.throw`，非 APIError 才会不经输出抛出，由入口包装（auth.ts 的 handler）脱敏记录后返回 500。
 * APIError 仍按原状态码返回。
 */
export const authApiErrorOptions = { throw: true } satisfies BetterAuthOptions['onAPIError']

export function logAuthApiError(request: Request, error?: unknown) {
  log.error('auth.api_error', {
    path: new URL(request.url).pathname,
    ...(error === undefined ? {} : errorFields(error)),
  })
}

function errorFields(error: unknown) {
  const name = error instanceof Error && /^\w{1,64}$/.test(error.name) ? error.name : undefined
  return { ...safeErrorSummary(error), ...(name && { errorName: name }) }
}

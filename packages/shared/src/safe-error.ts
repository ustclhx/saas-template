/**
 * 数据库异常的安全摘要：Drizzle 的查询异常把 SQL 与参数（会话令牌、收件地址、验证码等）拼进 message 与 stack，
 * postgres.js 的异常消息也可能带参数值；结构化日志的脱敏只按字段名处理，管不到 message 里的值。
 * 日志与错误上报遇到这类异常只留固定错误类型与 Postgres 的 SQLSTATE 错误码。
 *
 * 按结构判断而不用 instanceof：本包不依赖 drizzle-orm，生产构建也可能改写类名。
 */
const SQLSTATE = /^[0-9A-Z]{5}$/
const MAX_CAUSE_DEPTH = 5

export type SafeErrorSummary = { readonly errorType: string; readonly dbCode?: string }

/** 异常或其 cause 链中任一环是数据库查询异常（Drizzle 查询异常或带 SQLSTATE 的驱动异常）。 */
export function isDatabaseError(error: unknown): boolean {
  return databaseLink(error) !== undefined
}

/** 写日志 / 上报用的错误摘要：只留固定错误类型与 SQLSTATE 错误码，不带 message、参数与 cause。 */
export function safeErrorSummary(error: unknown): SafeErrorSummary {
  const link = databaseLink(error)
  if (link)
    return link.code
      ? { errorType: 'database_error', dbCode: link.code }
      : { errorType: 'database_error' }
  return { errorType: error instanceof Error ? 'error' : 'unknown' }
}

/** 数据库异常的替代消息，如 `database_error 23514`。 */
export function safeErrorMessage(error: unknown): string {
  const { errorType, dbCode } = safeErrorSummary(error)
  return dbCode ? `${errorType} ${dbCode}` : errorType
}

function databaseLink(error: unknown): { code?: string } | undefined {
  let current: unknown = error
  let found: { code?: string } | undefined
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current && typeof current === 'object'; depth++) {
    const link = current as { code?: unknown; query?: unknown; params?: unknown; cause?: unknown }
    if (typeof link.code === 'string' && SQLSTATE.test(link.code)) return { code: link.code }
    // Drizzle 的 DrizzleQueryError：带 query 字符串与 params 数组，驱动异常在 cause 里
    if (typeof link.query === 'string' && Array.isArray(link.params)) found ??= {}
    current = link.cause
  }
  return found
}

/**
 * 写日志用的错误摘要：只留固定错误类型与 Postgres 的 SQLSTATE 错误码。
 * Drizzle 的查询异常把 SQL 与参数（含会话令牌）写进 message 与 stack，postgres.js 的异常也带参数，
 * 原样记日志会泄露令牌；结构化日志的脱敏只按字段名处理，管不到 message 里的值。
 */
export function safeErrorSummary(error: unknown): { errorType: string; dbCode?: string } {
  let current: unknown = error
  for (let depth = 0; depth < 5 && current && typeof current === 'object'; depth++) {
    const code = (current as { code?: unknown }).code
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code))
      return { errorType: 'database_error', dbCode: code }
    current = (current as { cause?: unknown }).cause
  }
  return { errorType: error instanceof Error ? 'error' : 'unknown' }
}

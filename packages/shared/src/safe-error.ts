/**
 * 数据库异常的安全摘要：Drizzle 的查询异常把 SQL 与参数（会话令牌、收件地址、验证码等）拼进 message 与 stack，
 * postgres.js 的异常消息也可能带参数值；结构化日志的脱敏只按字段名处理，管不到 message 里的值。
 * 日志与错误上报遇到这类异常只留固定错误类型与 Postgres 的 SQLSTATE 错误码。
 *
 * 按结构判断而不用 instanceof：本包不依赖 drizzle-orm，生产构建也可能改写类名。
 */
const SQLSTATE = /^[0-9A-Z]{5}$/
/** 沿 cause 与 AggregateError.errors 最多查看的异常个数（广度优先，防循环）；与 Sentry LinkedErrors 默认展开 5 层相当并留余量 */
const MAX_LINKS = 32

export type SafeErrorSummary = { readonly errorType: string; readonly dbCode?: string }

/**
 * 异常本身、cause 链或 AggregateError.errors 里任一环是数据库查询异常
 * （Drizzle 查询异常或带 SQLSTATE 的驱动异常）。Sentry 会把这两种关联都展开上报。
 * 查满上限仍有没看过的关联异常时无法确认安全，同样按需要脱敏处理（宁可多遮，不漏）。
 */
export function isDatabaseError(error: unknown): boolean {
  return databaseLink(error) !== undefined
}

/** 写日志 / 上报用的错误摘要：只留固定错误类型与 SQLSTATE 错误码，不带 message、参数与 cause。 */
export function safeErrorSummary(error: unknown): SafeErrorSummary {
  const link = databaseLink(error)
  // 超出查看上限、无法确认是否含数据库异常
  if (link?.unchecked) return { errorType: 'unchecked_error' }
  if (link)
    return link.code
      ? { errorType: 'database_error', dbCode: link.code }
      : { errorType: 'database_error' }
  return { errorType: error instanceof Error ? 'error' : 'unknown' }
}

/** 需脱敏异常的替代消息，如 `database_error 23514`、超出查看上限时 `unchecked_error`。 */
export function safeErrorMessage(error: unknown): string {
  const { errorType, dbCode } = safeErrorSummary(error)
  return dbCode ? `${errorType} ${dbCode}` : errorType
}

/**
 * 交给平台或任务引擎保存的错误（队列与定时任务的未捕获异常、Workflow 步骤的失败原因）：
 * 数据库异常换成只带固定错误类型、SQLSTATE 与调用栈的同名错误，其余原样返回。
 */
export function withoutDatabaseDetails(error: unknown): unknown {
  if (!isDatabaseError(error)) return error
  const safe = new Error(safeErrorMessage(error))
  if (error instanceof Error) {
    safe.name = error.name
    safe.stack = [`${safe.name}: ${safe.message}`, stackFrames(error.stack)]
      .filter(Boolean)
      .join('\n')
  }
  return safe
}

/** 调用栈只留 `at ...` 帧：首行重复了 message。 */
export function stackFrames(stack: string | undefined): string | undefined {
  return stack
    ?.split('\n')
    .filter((line) => /^\s+at /.test(line))
    .join('\n')
}

/** 广度优先查看 cause 与 errors；先找到的 SQLSTATE 优先，只有 Drizzle 查询异常时不带错误码 */
// 查满 MAX_LINKS 个仍有未查看的关联异常、且尚未找到数据库异常时返回 unchecked
function databaseLink(error: unknown): { code?: string; unchecked?: true } | undefined {
  const queue: unknown[] = [error]
  const seen = new Set<object>()
  let found: { code?: string } | undefined
  while (queue.length > 0 && seen.size < MAX_LINKS) {
    const current = queue.shift()
    if (!current || typeof current !== 'object' || seen.has(current)) continue
    seen.add(current)
    const link = current as {
      code?: unknown
      query?: unknown
      params?: unknown
      cause?: unknown
      errors?: unknown
    }
    if (typeof link.code === 'string' && SQLSTATE.test(link.code)) return { code: link.code }
    // Drizzle 的 DrizzleQueryError：带 query 字符串与 params 数组，驱动异常在 cause 里
    if (typeof link.query === 'string' && Array.isArray(link.params)) found ??= {}
    queue.push(link.cause)
    if (Array.isArray(link.errors)) queue.push(...link.errors)
  }
  if (found) return found
  const pending = queue.some((item) => item && typeof item === 'object' && !seen.has(item))
  return pending ? { unchecked: true } : undefined
}

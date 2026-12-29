/// <reference path="./async-hooks.d.ts" />
/**
 * 请求 ID 与结构化日志（design 决策 2，specs/observability「结构化日志」），经 `@saas/shared/log` 单独导出：
 * 依赖 `node:async_hooks`，不能进入浏览器包。
 *
 * - 入口（web 的 fetch、jobs 的 queue / scheduled / Workflow）用 `withLogContext` 建立上下文，
 *   同一调用链中的日志自动带上请求 ID 等字段；拿到空间与用户后用 `setLogContext` 补充。
 * - 投递队列消息、启动 Workflow 时用 `withRequestId` 带上当前请求 ID；消费端从消息中恢复。
 * - 日志一行一个 JSON 对象，输出前经 `redact` 脱敏。
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { newId } from './id.ts'
import { redact } from './redact.ts'
import { reportedPath } from './route-path.ts'
import { isDatabaseError, safeErrorMessage } from './safe-error.ts'

export { isSensitiveKey, REDACTED, redact, redactConsoleErrors } from './redact.ts'

export interface LogContext {
  readonly requestId?: string
  readonly workspaceId?: string
  readonly userId?: string
  readonly [field: string]: unknown
}

export type LogLevel = 'info' | 'warn' | 'error'
/**
 * 日志字段。`level`、`event` 是日志自身的级别与事件名，字段不能占用：业务上的事件名请用 `eventName`
 * （类型在此拦住；运行时 writeLog 也以参数为准，防止 any 绕过后覆盖）。
 */
export type LogFields = Readonly<Record<string, unknown>> & {
  readonly level?: never
  readonly event?: never
}

// 本包不引入 DOM / Workers 的全局类型，只声明用到的 console 方法
declare const console: {
  log(line: string): void
  warn(line: string): void
  error(line: string): void
}

const storage = new AsyncLocalStorage<Record<string, unknown>>()

/** 请求 ID：UUIDv7（时间有序，便于按时间检索） */
export function newRequestId(): string {
  return newId()
}

/** 在当前上下文的基础上合并 `fields`（值为 undefined 的字段忽略）后执行 `fn` */
export function withLogContext<R>(fields: LogContext, fn: () => R): R {
  return storage.run({ ...storage.getStore(), ...defined(fields) }, fn)
}

/** 向当前上下文补充字段（如鉴权后得到的 workspaceId / userId）；不在上下文中时忽略 */
export function setLogContext(fields: LogContext): void {
  const store = storage.getStore()
  if (store) Object.assign(store, defined(fields))
}

export function getLogContext(): LogContext {
  return { ...storage.getStore() }
}

/** 错误上报里的请求地址：去掉查询与片段；路径里的令牌（分享页、分享卡片、文件分享与重置密码链接）遮掉。 */
function reportedUrl(url: string): string {
  const [bare = ''] = url.split(/[?#]/)
  const origin = /^[a-z][a-z0-9+.-]*:\/\/[^/]*/i.exec(bare)?.[0] ?? ''
  return `${origin}${reportedPath(bare.slice(origin.length))}`
}

/** 错误上报里的来源页地址：按请求地址的规则处理；`//主机/路径` 补上协议当完整地址处理，不是字符串的丢弃 */
function reportedReferer(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  return reportedUrl(value.startsWith('//') ? `https:${value}` : value)
}

/** 错误上报里的请求头：来源页地址单独处理，其余交给 redact */
function reportedHeaders(headers: unknown): unknown {
  if (typeof headers !== 'object' || headers === null) return headers
  return Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [
      name,
      name.toLowerCase() === 'referer' ? reportedReferer(value) : value,
    ]),
  )
}

/**
 * Sentry 的 beforeSend：复用统一脱敏，只保留定位所需的身份 ID，不采集请求正文与面包屑。
 * 原始异常是数据库查询异常时，各层异常的消息换成固定错误类型与 SQLSTATE（safe-error.ts），不上报 SQL 参数。
 */
export function sentryBeforeSend<T extends object>(
  event: T,
  hint?: { readonly originalException?: unknown },
): T {
  const value = event as Record<string, unknown>
  const exception = value.exception as { values?: Record<string, unknown>[] } | undefined
  const scrubbed =
    exception?.values && isDatabaseError(hint?.originalException)
      ? {
          exception: {
            ...exception,
            values: exception.values.map((entry) => ({
              ...entry,
              value: safeErrorMessage(hint?.originalException),
            })),
          },
        }
      : {}
  const { requestId, workspaceId, userId } = getLogContext()
  const request = value.request as Record<string, unknown> | undefined
  const user = value.user as { id?: string } | undefined
  return redact({
    ...value,
    ...scrubbed,
    breadcrumbs: undefined,
    user: userId || user?.id ? { id: userId ?? user?.id } : undefined,
    request: request
      ? {
          method: request.method,
          url: typeof request.url === 'string' ? reportedUrl(request.url) : undefined,
          headers: reportedHeaders(request.headers),
        }
      : undefined,
    tags: {
      ...(value.tags as object),
      ...Object.fromEntries(
        Object.entries({ requestId, workspaceId, userId }).filter(
          ([, value]) => value !== undefined,
        ),
      ),
    },
  }) as T
}

export function currentRequestId(): string | undefined {
  const requestId = storage.getStore()?.requestId
  return typeof requestId === 'string' ? requestId : undefined
}

/** 给队列消息 / Workflow 参数带上当前请求 ID；不在请求上下文中时原样返回 */
export function withRequestId<T extends object>(message: T): T & { requestId?: string } {
  const requestId = currentRequestId()
  return requestId === undefined ? message : { ...message, requestId }
}

/**
 * 合并日志行：上下文与字段在前，最后写回 level / event。
 * 两者保持在行首，同时不被异步上下文或字段覆盖（正常与序列化失败两条路径共用）。
 */
function logEntry(
  level: LogLevel,
  event: string,
  context: Readonly<Record<string, unknown>> | undefined,
  fields: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const entry: Record<string, unknown> = { level, event, ...context, ...fields }
  entry.level = level
  entry.event = event
  return entry
}

/**
 * 输出一行结构化日志：`{ level, event, ...上下文, ...fields }`，经脱敏后序列化。
 * `error` 字段可以直接传入捕获到的异常，输出时只保留 name / message / stack。写日志本身不会抛错。
 */
export function writeLog(level: LogLevel, event: string, fields: LogFields = {}): void {
  let line: string
  try {
    line = JSON.stringify(redact(logEntry(level, event, storage.getStore(), fields)))
  } catch {
    // 日志永远不影响业务流程：字段无法序列化（如 getter 抛错）时只记录事件名
    line = JSON.stringify(
      logEntry(level, event, redact(storage.getStore() ?? {}) as LogFields, { logError: true }),
    )
  }
  if (level === 'error') console.error(line)
  else if (level === 'warn') console.warn(line)
  else console.log(line)
}

export const log = {
  info: (event: string, fields?: LogFields) => writeLog('info', event, fields),
  warn: (event: string, fields?: LogFields) => writeLog('warn', event, fields),
  error: (event: string, fields?: LogFields) => writeLog('error', event, fields),
}

function defined(fields: LogContext): Record<string, unknown> {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined))
}

/** 目标入口注入观测实现；业务不加载任何 Sentry 平台 SDK。 */
export interface JobObserver {
  tagContext(): void
  captureException(error: unknown): void
  run?<T>(handle: () => T): T
  close?(timeoutMs: number): Promise<unknown>
}

/** Node 暂以共享日志记录固定错误类型，不输出外部异常中的凭据或内容。 */
export const logJobObserver: JobObserver = {
  tagContext() {},
  captureException(error) {
    log.error('jobs.exception', { errorType: error instanceof Error ? error.name : typeof error })
  },
}

/** 在已有 ALS 身份内创建观测 scope；外围持久化错误采集后仍由引擎处理。 */
export async function withJobObserver<T>(observer: JobObserver, handle: () => Promise<T>) {
  const run = async () => {
    try {
      return await handle()
    } catch (error) {
      observer.captureException(error)
      throw error
    }
  }
  return observer.run ? observer.run(run) : run()
}

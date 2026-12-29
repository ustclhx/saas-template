// 从本机构建产物的输出与事件里，按请求编号找到某次请求的诊断记录；test/front/error-exit.mjs 使用
const parsed = (text) => {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/** 运行时输出里的结构化日志；行首可能有本地工具加的级别标记与颜色 */
export function logEntries(output) {
  return output.split('\n').flatMap((line) => {
    const start = line.indexOf('{"level":')
    return (start < 0 ? null : parsed(line.slice(start, line.lastIndexOf('}') + 1))) ?? []
  })
}

/** 接收端收到的异常事件：每个请求体按行分成信封头、条目头与条目 */
export function errorEvents(bodies) {
  return bodies
    .flatMap((body) => body.split('\n').map(parsed))
    .filter((item) => Array.isArray(item?.exception?.values))
}

const KIND = /^database_error\b/
/** 按来源列出目标诊断：Sentry 事件，或指定事件名的日志 */
const isTarget = {
  Sentry: (event) => event.exception.values.some(({ value }) => KIND.test(value)),
  'admin.gate_unavailable': (entry) => KIND.test(entry.error?.message),
  'auth.library_log': (entry) => KIND.test(entry.errorType),
}

/** 这次请求有没有留下目标诊断：先按请求编号匹配，再核对来源与错误类型 */
export function hasDiagnosis(source, requestId, { logs, events }) {
  if (!requestId) return false
  return source === 'Sentry'
    ? events.some((event) => event.tags?.requestId === requestId && isTarget.Sentry(event))
    : logs.some(
        (entry) =>
          entry.requestId === requestId && entry.event === source && isTarget[source](entry),
      )
}

/** 这次请求有没有自己的请求日志，且路径与状态一致 */
export function hasRequestLog(requestId, path, status, logs) {
  return logs.some(
    (entry) =>
      Boolean(requestId) &&
      entry.requestId === requestId &&
      entry.event === 'http.request' &&
      entry.path === path &&
      entry.status === status,
  )
}

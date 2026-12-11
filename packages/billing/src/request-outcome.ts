/**
 * 适配器给支付平台的报错补充「对账要据此决定能不能重发」的事实，错误类型和文字不变，其他调用方不受影响。
 * 只在确切知道时才标；没有标记一律按结果不明处理（bound-daily-billing-jobs 决策 4、6）。
 */
const notExecuted = new WeakSet<object>()
const missing = new WeakSet<object>()

const tag = (set: WeakSet<object>, error: unknown) => {
  if (typeof error === 'object' && error !== null) set.add(error)
  return error
}

/** 请求确定没有在平台上执行：还没发出就停下，或平台以权限、限流为由拒绝 */
export const markRequestNotExecuted = (error: unknown) => tag(notExecuted, error)
export const isRequestNotExecuted = (error: unknown) =>
  typeof error === 'object' && error !== null && notExecuted.has(error)

/** 平台明确回答这个编号的订阅不存在；权限、限流、服务器与网络错误都不算 */
export const markSubscriptionMissing = (error: unknown) => tag(missing, error)
export const isSubscriptionMissing = (error: unknown) =>
  typeof error === 'object' && error !== null && missing.has(error)

/** 等待一个不支持中止的操作；信号中止时立刻抛错，不再等它 */
export async function abortable<T>(operation: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return operation
  signal.throwIfAborted()
  let onAbort = () => {}
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return await Promise.race([operation, aborted])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

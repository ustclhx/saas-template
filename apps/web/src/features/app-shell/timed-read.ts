/**
 * 浏览器端的一次读取：超过 `ms` 或 `parent` 取消时中止请求（AbortSignal 传给 server function，
 * 浏览器真正断开连接）并按失败返回，不留挂起的请求；调用方据此退避，不与上一笔重叠。
 */
export async function timedRead<T>(
  read: (signal: AbortSignal) => Promise<T>,
  ms: number,
  parent?: AbortSignal,
): Promise<T> {
  const controller = new AbortController()
  const abort = () => controller.abort()
  parent?.addEventListener('abort', abort, { once: true })
  if (parent?.aborted) abort()
  const timer = setTimeout(abort, ms)
  try {
    return await Promise.race([
      read(controller.signal),
      new Promise<never>((_, reject) => {
        const fail = () => reject(new Error('Read aborted'))
        if (controller.signal.aborted) fail()
        else controller.signal.addEventListener('abort', fail, { once: true })
      }),
    ])
  } finally {
    clearTimeout(timer)
    parent?.removeEventListener('abort', abort)
  }
}

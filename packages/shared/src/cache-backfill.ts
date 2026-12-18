/** 请求结束前仍要跑完的后台任务（Workers `ctx.waitUntil`、自托管后台队列），结构与 platform 的 BackgroundTasks 兼容。 */
export interface CacheBackfillBackground {
  waitUntil(task: Promise<unknown>): void
}

/**
 * 「查库后回填缓存」统一入口：缓存只是加速，写失败（同键 429 限流、5xx、网络错误）只交给 onError 记日志，
 * 不能让已查到的值跟着失败；有后台任务能力时不等写完（同键限流重试从 1 秒起退避，会拖过调用方的截止时间）。
 * 用法：`await backfillCache(() => cache.put(...), { background, onError })`，之后直接返回已查到的值。
 */
export async function backfillCache(
  write: () => Promise<unknown>,
  options: {
    readonly background?: CacheBackfillBackground | undefined
    readonly onError: (error: unknown) => void
  },
): Promise<void> {
  const task = Promise.resolve()
    .then(write)
    .then(
      () => undefined,
      (error: unknown) => options.onError(error),
    )
  if (options.background) options.background.waitUntil(task)
  else await task
}

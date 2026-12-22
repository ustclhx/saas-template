// Durable Object 的请求不经 Worker 入口的 fetch：入口启动时只导出类（exports.ts），
// 工具注册表与 Worker 插件注册表由 plugins.worker.gen.ts 在加载时登记，而它只在首个动态请求时才加载。
// 生成文件 plugins.worker-exports.gen.ts 在这里登记加载函数，实例在首轮对话前等它完成（只加载一次）。

let load: (() => Promise<unknown>) | undefined
let ready: Promise<void> | undefined

export function setAgentWorkerSetup(loader: () => Promise<unknown>): void {
  load = loader
}

/** 等待工具与插件注册完成；没有登记加载函数（单元测试）时直接返回。加载失败不缓存，下一轮重试。 */
export function agentWorkerSetup(): Promise<void> {
  if (!load) return Promise.resolve()
  ready ??= load().then(
    () => undefined,
    (error: unknown) => {
      ready = undefined
      throw error
    },
  )
  return ready
}

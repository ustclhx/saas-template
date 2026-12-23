// Worker 的共享初始化：插件注册表、工具登记等只在首次需要时完成一次。
// web Worker 入口启动时只求值类导出（Durable Object、Workflow 类），fetch 之外直接被唤醒的类实例
// 不经入口的 fetch，用到这些登记前先 `await workerSetup()`。生成文件 plugins.worker-exports.gen.ts 登记初始化函数；
// 动态请求经入口的 loadDynamic 走同一份初始化（plugins.worker.gen.ts 的 setupWorkerPlugins，幂等）。
//
// 只缓存成功结果与进行中的初始化：初始化函数抛错时下一次重试。模块求值本身抛错时运行时会记住该错误，
// 同一隔离环境内再次 import() 仍然失败，所以能失败、要重试的登记不放在模块顶层，而放进初始化函数。
// 单独成模块并有自己的子路径：类导出模块启动时就求值它，不能连带求值数据库驱动等适配器。

let initialize: (() => Promise<void>) | undefined
let ready: Promise<void> | undefined

/** 登记共享初始化（由生成文件调用一次） */
export function setWorkerSetup(next: () => Promise<void>): void {
  initialize = next
  ready = undefined
}

/** 等待共享初始化完成；未登记（单元测试、未启用相关插件）时直接返回。失败不缓存，下一次重试。 */
export function workerSetup(): Promise<void> {
  if (!initialize) return Promise.resolve()
  ready ??= initialize().catch((error: unknown) => {
    ready = undefined
    throw error
  })
  return ready
}

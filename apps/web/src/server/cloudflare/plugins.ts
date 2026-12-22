// Cloudflare Worker 侧插件扩展点（openspec add-plugin-system 决策 5）；目标中立部分见 features/plugins/contract.ts。
import type { PluginBinding } from '@saas/config'
import type { PluginFetch } from '../../features/plugins/contract.ts'
import type { WebAiRuntime } from '../runtime.ts'

/**
 * Worker 入口（清单 entries.worker）的 default 导出，首个动态请求或类实例首次初始化时才加载。
 * 类导出（Durable Object、Workflow 类）不写在这里，写在 entries.workerExports。
 */
export interface WorkerPluginModule {
  /**
   * 登记副作用（删号步骤、注册表等），由 plugins.worker.gen.ts 的 setupWorkerPlugins 在本隔离环境里成功调用一次；
   * 抛错时下一次重试。不要把这类登记写在模块顶层：模块求值失败会被运行时记住，同一隔离环境内无法恢复。
   */
  setup?: () => void
  fetch?: PluginFetch<[env: Cloudflare.Env, ctx: ExecutionContext]>
  createAiWorkflow?: (env: Cloudflare.Env) => WebAiRuntime['workflow']
}

/** 只声明绑定、没有 worker 入口的插件也在列表中，entry 省略；bindings 为清单 bindings.web */
export interface WorkerPluginRegistration {
  readonly id: string
  readonly entry?: WorkerPluginModule
  readonly bindings: readonly Pick<PluginBinding, 'name' | 'kind' | 'optional'>[]
}

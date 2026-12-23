// Cloudflare Worker 侧插件扩展点（openspec add-plugin-system 决策 5）；目标中立部分见 features/plugins/contract.ts。
import type { PluginBinding } from '@saas/config'
import type { PluginFetch } from '../../features/plugins/contract.ts'
import type { WebAiRuntime } from '../runtime.ts'

/**
 * 同步登记钩子：返回值类型不是单独的 void，`async setup()` 返回的 Promise 因此不能赋给它
 * （单独 void 的函数类型接受任何返回值）
 */
// biome-ignore lint/suspicious/noConfusingVoidType: 与 undefined 的联合正是为了拒绝返回 Promise 的函数
export type WorkerPluginSetup = () => void | undefined

/**
 * Worker 入口（清单 entries.worker）的 default 导出，首个动态请求或类实例首次初始化时才加载。
 * 类导出（Durable Object、Workflow 类）不写在这里，写在 entries.workerExports。
 */
export interface WorkerPluginModule {
  /**
   * 登记副作用（删号步骤、注册表等），由 plugins.worker.gen.ts 的 setupWorkerPlugins 调用，成功一次后本隔离环境不再调用；
   * 抛错时下一次重试，所以只能做按编号覆盖的登记（如 `registerDeletionStep(kind, id, step)`、`setXxx(...)`），
   * 重复执行结果相同。只能是同步函数：返回 Promise 的写法类型上不通过，运行时返回 thenable 也按失败处理。
   * 不要把这类登记写在模块顶层：模块求值失败会被运行时记住，同一隔离环境内无法恢复。
   */
  setup?: WorkerPluginSetup
  fetch?: PluginFetch<[env: Cloudflare.Env, ctx: ExecutionContext]>
  createAiWorkflow?: (env: Cloudflare.Env) => WebAiRuntime['workflow']
}

/** 只声明绑定、没有 worker 入口的插件也在列表中，entry 省略；bindings 为清单 bindings.web */
export interface WorkerPluginRegistration {
  readonly id: string
  readonly entry?: WorkerPluginModule
  readonly bindings: readonly Pick<PluginBinding, 'name' | 'kind' | 'optional'>[]
}

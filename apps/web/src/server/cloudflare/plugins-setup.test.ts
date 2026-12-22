import { expect, it, vi } from 'vitest'
import type { WorkerPluginModule } from './plugins.ts'

// 用例导入整条插件 Worker 入口链（agents SDK 等），机器负载高时会超过默认 5 秒
vi.setConfig({ testTimeout: 20_000 })

// 启用插件的共享初始化（plugins.worker.gen.ts 的 setupWorkerPlugins）在本隔离环境里能成功执行：
// 工具名冲突、智能体引用不存在的工具等固定配置错误在 `pnpm test` 里就报出，不留到线上首个动态请求。
it('启用插件的 Worker 登记能完成，重复调用不重复登记', async () => {
  const { setupWorkerPlugins } = await import('../../plugins.worker.gen.ts')
  expect(() => setupWorkerPlugins()).not.toThrow()
  expect(() => setupWorkerPlugins()).not.toThrow()
})

it('setup 只能是同步函数：返回 Promise 的写法类型上不通过', () => {
  const sync: WorkerPluginModule = { setup() {} }
  const asyncSetup: WorkerPluginModule = {
    // @ts-expect-error 异步 setup 在登记完成前就会被当作成功，类型上拒绝
    async setup() {},
  }
  expect([sync, asyncSetup].map((entry) => typeof entry.setup)).toEqual(['function', 'function'])
})

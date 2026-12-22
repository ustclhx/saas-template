import { expect, it, vi } from 'vitest'
import { agentWorkerSetup, setAgentWorkerSetup } from '../src/worker/setup.ts'

it('实例首轮对话前只加载一次插件注册表，加载失败时下一轮重试', async () => {
  // 未登记加载函数（单元测试与未启用生成文件时）直接通过
  await expect(agentWorkerSetup()).resolves.toBeUndefined()

  const load = vi
    .fn<() => Promise<unknown>>()
    .mockRejectedValueOnce(new Error('chunk load failed'))
    .mockResolvedValue({})
  setAgentWorkerSetup(load)
  await expect(agentWorkerSetup()).rejects.toThrow('chunk load failed')
  await expect(Promise.all([agentWorkerSetup(), agentWorkerSetup()])).resolves.toEqual([
    undefined,
    undefined,
  ])
  await agentWorkerSetup()
  expect(load).toHaveBeenCalledTimes(2)
})

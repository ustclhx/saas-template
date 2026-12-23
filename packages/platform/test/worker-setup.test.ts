import { expect, it, vi } from 'vitest'
import { setWorkerSetup, workerSetup } from '../src/cloudflare/worker-setup.ts'

it('共享初始化只缓存成功与进行中的结果，失败后下一次重试', async () => {
  // 未登记初始化函数（单元测试与未启用相关插件）时直接通过
  await expect(workerSetup()).resolves.toBeUndefined()

  const initialize = vi
    .fn<() => Promise<void>>()
    .mockRejectedValueOnce(new Error('duplicate tool'))
    .mockResolvedValue(undefined)
  setWorkerSetup(initialize)
  await expect(workerSetup()).rejects.toThrow('duplicate tool')
  await expect(Promise.all([workerSetup(), workerSetup()])).resolves.toEqual([undefined, undefined])
  await workerSetup()
  expect(initialize).toHaveBeenCalledTimes(2)
})

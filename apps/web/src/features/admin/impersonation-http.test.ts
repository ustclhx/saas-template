import { expect, it, vi } from 'vitest'
import type { WebRuntime } from '../../server/runtime.ts'
import { handleAuthRequest } from './impersonation-http.ts'

// 只看后台登记；权限与审计在 test/admin-users.test.ts（真实数据库）。

const request = () => new Request('http://localhost:3000/api/auth/sign-in/email-otp')

function runtimeWith(handler: () => Promise<Response>) {
  const waitUntil = vi.fn<(promise: Promise<unknown>) => void>()
  return {
    waitUntil,
    runtime: { auth: { handler }, background: { waitUntil } } as unknown as WebRuntime,
  }
}

it('处理开始就登记到后台，登记的任务等处理完才结束', async () => {
  let finish = (_: Response) => {}
  const { runtime, waitUntil } = runtimeWith(
    () =>
      new Promise((resolve) => {
        finish = resolve
      }),
  )
  const response = handleAuthRequest(request(), runtime)
  expect(waitUntil).toHaveBeenCalledOnce()
  const settled = vi.fn()
  const registered = waitUntil.mock.calls[0]?.[0].then(settled)
  await new Promise((resolve) => setTimeout(resolve, 5))
  expect(settled).not.toHaveBeenCalled()
  finish(new Response('signed in'))
  await registered
  // 响应正文只归调用方，后台不读也不留
  expect(settled).toHaveBeenCalledWith(undefined)
  expect(await (await response).text()).toBe('signed in')
})

it('处理出错时调用方照常收到错误，后台任务不再抛一次', async () => {
  const { runtime, waitUntil } = runtimeWith(async () => {
    throw new Error('unexpected')
  })
  await expect(handleAuthRequest(request(), runtime)).rejects.toThrow('unexpected')
  await expect(waitUntil.mock.calls[0]?.[0]).resolves.toBeUndefined()
})

it('没有后台能力的运行环境照常处理', async () => {
  const runtime = { auth: { handler: async () => new Response('ok') } } as unknown as WebRuntime
  expect((await handleAuthRequest(request(), runtime)).status).toBe(200)
})

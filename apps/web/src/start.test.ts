import { AppError } from '@saas/shared'
import { expect, it, vi } from 'vitest'

const setResponseStatus = vi.hoisted(() => vi.fn())
vi.mock('@tanstack/react-start/server', () => ({ setResponseStatus }))
vi.mock('./server/sentry.ts', () => ({ captureServerError: vi.fn() }))

import { startInstance } from './start.ts'

/** 按框架顺序执行全站函数中间件，最里层是抛错的函数 */
async function call(error: Error) {
  setResponseStatus.mockClear()
  const { functionMiddleware = [] } = await startInstance.getOptions()
  const run = functionMiddleware.reduceRight<() => Promise<unknown>>(
    (next, middleware) => () =>
      (
        middleware as unknown as {
          options: { server: (ctx: { next: () => Promise<unknown> }) => Promise<unknown> }
        }
      ).options.server({ next }),
    () => Promise.reject(error),
  )
  await expect(run()).rejects.toBe(error)
}

it('页面内部调用遇到限流不可用时状态是 503，不是框架默认的 200', async () => {
  await call(new AppError('CACHE_UNAVAILABLE', 'Cache is unavailable', { status: 503 }))
  expect(setResponseStatus).toHaveBeenCalledExactlyOnceWith(503)
})

it('其他错误不改状态', async () => {
  await call(new AppError('RATE_LIMITED', 'limited', { status: 429 }))
  await call(new Error('boom'))
  expect(setResponseStatus).not.toHaveBeenCalled()
})

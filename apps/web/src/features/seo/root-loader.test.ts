import { describe, expect, it, vi } from 'vitest'

// server function 直接执行 handler；真实的会话与设置读取链路保留，只让 runtime 的 db / auth 抛错
vi.mock('@tanstack/react-start', async (original) => {
  const actual = await original<typeof import('@tanstack/react-start')>()
  const createServerFn = () => {
    const builder = {
      middleware: () => builder,
      inputValidator: () => builder,
      validator: () => builder,
      handler: (handle: (options: unknown) => unknown) => (options?: unknown) =>
        handle(options ?? {}),
    }
    return builder
  }
  return { ...actual, createServerFn }
})
vi.mock('@tanstack/react-start/server', async (original) => ({
  ...(await original<typeof import('@tanstack/react-start/server')>()),
  getRequest: () => new Request('https://example.test/blog', { headers: { cookie: 'session=x' } }),
}))
vi.mock('@saas/shared/log', () => ({ log: { warn: vi.fn(), error: vi.fn(), info: vi.fn() } }))

const failing = () => {
  throw new Error('connect ECONNREFUSED')
}
vi.mock('../../server/runtime.ts', async (original) => ({
  ...(await original<typeof import('../../server/runtime.ts')>()),
  getWebRuntime: () => ({
    config: { APP_URL: 'https://example.test' },
    get db() {
      return failing()
    },
    get auth() {
      return failing()
    },
    cache: { get: failing, put: failing, delete: failing },
  }),
}))

import { Route } from '../../routes/__root.tsx'

const load = () =>
  (
    Route.options.loader as unknown as (context: {
      location: { pathname: string }
    }) => Promise<Record<string, unknown>>
  )({ location: { pathname: '/blog' } })

describe('根 loader 在数据库与认证故障时降级（public-site-availability）', () => {
  it('runtime 的 db / auth 抛错时仍 resolve：公告按「这次没读到」（null）返回', async () => {
    await expect(load()).resolves.toMatchObject({
      announcement: null,
      appUrl: 'https://example.test',
    })
  })

  it('统计配置合在一次请求里；未配置 pvuv 时 loader 数据不带 pvuv 键（水合数据与引入前相同）', async () => {
    const data = await load()
    expect(data.plausible).toBeNull()
    // 根加载数据不含会话相关内容（模拟登录由横幅水合后读取）
    expect(Object.keys(data).sort()).toEqual(['announcement', 'appUrl', 'plausible'])
  })
})

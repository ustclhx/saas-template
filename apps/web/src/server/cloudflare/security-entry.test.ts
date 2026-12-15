import { AppError } from '@saas/shared'
import { afterEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  checkEnv: vi.fn(),
  start: vi.fn(),
  capture: vi.fn(),
  projectGate: vi.fn(),
  meta: { requestId: 'server-generated-request-id', clientIp: '198.51.100.1' },
}))
vi.mock('@tanstack/react-start/server', () => ({
  createStartHandler: () => mocks.start,
  defaultStreamHandler: vi.fn(),
}))
// 环境校验通过时 Cloudflare 入口在交给 Start 之前装配运行时；这里只给出能装配的空壳
vi.mock('@saas/platform/cloudflare', () => ({
  createCloudflareRequestMetadata: () => mocks.meta,
  createCloudflareBackgroundTasks: () => ({}),
  createCloudflareDatabase: () => ({}),
  createCloudflareKv: () => ({}),
  createCloudflareQueue: () => ({}),
  createCloudflareRateLimiter: () => ({}),
}))
vi.mock('../../features/plugins/extensions.ts', () => ({
  runPluginFetch: async () => null,
  createPluginAiWorkflow: () => ({ available: false }),
}))
vi.mock('@saas/storage/cloudflare', () => ({ createCloudflareStorage: () => ({}) }))
vi.mock('@saas/auth', async (original) => ({
  ...(await original<typeof import('@saas/auth')>()),
  parseAuthEnv: () => ({}),
}))
vi.mock('@saas/config', async (original) => ({
  ...(await original<typeof import('@saas/config')>()),
  loadEnv: () => ({}),
}))
vi.mock('../../server/cloudflare/env.ts', () => ({
  checkEnv: mocks.checkEnv,
  pluginBindingStatus: () => ({}),
  webEnvSchema: {},
}))
vi.mock('../project-gate.ts', () => ({ staticFirst: true, gateProjectRequest: mocks.projectGate }))
vi.mock('../../server/cloudflare/sentry.ts', () => ({
  instrumentWeb: (handler: unknown) => handler,
  captureServerError: mocks.capture,
  sentryEnabled: () => false,
}))
vi.mock('../../node/request-runtime.ts', () => ({
  requestWebRuntime: () => ({
    requestMeta: mocks.meta,
    observability: { captureError: mocks.capture },
  }),
}))
vi.mock('../../features/admin/gate.ts', () => ({ gateAdminRequest: (request: Request) => request }))
vi.mock('../../features/api-keys/gate.ts', () => ({
  gatePublicApiRequest: () => null,
  isPublicApiPath: () => false,
}))
vi.mock('../../features/i18n/gate.ts', () => ({ gateLocaleRequest: (request: Request) => request }))
vi.mock('../../features/i18n/request.server.ts', () => ({
  localizeRequest: (_request: unknown, _runtime: unknown, next: () => unknown) => next(),
}))

import node from '../../server.node.ts'
import cloudflare from '../../server.ts'
import { markServerFnEntered } from '../server-fn-guard.ts'

afterEach(() => vi.resetAllMocks())

function assertHeaders(response: Response, https: boolean) {
  expect(response.headers.get('x-request-id')).toBe(mocks.meta.requestId)
  expect(response.headers.get('x-frame-options')).toBe('DENY')
  expect(response.headers.get('x-content-type-options')).toBe('nosniff')
  expect(response.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin')
  expect(response.headers.has('strict-transport-security')).toBe(https)
  expect(response.headers.get('content-security-policy-report-only')).toContain(
    "frame-ancestors 'none'",
  )
}

describe.each(['cloudflare', 'node'] as const)('%s 响应入口安全头', (target) => {
  const call = (https = true) => {
    const request = new Request(`${https ? 'https' : 'http'}://example.test/login`, {
      headers: { 'x-request-id': 'forged' },
    })
    return target === 'node'
      ? node.fetch(request)
      : cloudflare.fetch(
          request as Parameters<typeof cloudflare.fetch>[0],
          {} as Cloudflare.Env,
          {} as ExecutionContext,
        )
  }
  it('只读重定向补头并保留 Location', async () => {
    const response = Response.redirect('https://example.test/next')
    mocks.start.mockResolvedValue(response)
    mocks.checkEnv.mockReturnValue(response)
    const result = await call(false)
    expect(result.status).toBe(302)
    expect(result.headers.get('location')).toBe('https://example.test/next')
    assertHeaders(result, false)
    expect(response.headers.has('x-frame-options')).toBe(false)
  })
  it('内部 AppError 顶层响应不暴露 code 或详情', async () => {
    const error = new AppError('PRIVATE_CREDIT_FAILURE', 'private failure', {
      status: 503,
      publicDetails: { secret: 'private' },
      expose: false,
    })
    mocks.start.mockRejectedValue(error)
    mocks.checkEnv.mockImplementation(() => {
      throw error
    })
    const response = await call()
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({
      error: { code: 'INTERNAL_ERROR', message: 'Internal error' },
    })
    // Cloudflare 的 instrumentWeb 在此测试中为透传；上报由独立 Sentry 测试验证。
    if (target === 'node') expect(mocks.capture).toHaveBeenCalledWith(error)
    assertHeaders(response, true)
  })
  it.each([new Error('private failure'), new AppError('DENIED', 'Denied', { status: 403 })])(
    '异常响应仍带安全头及可信请求 ID',
    async (error) => {
      mocks.start.mockRejectedValue(error)
      mocks.checkEnv.mockImplementation(() => {
        throw error
      })
      const response = await call()
      expect(response.status).toBe(error instanceof AppError ? 403 : 500)
      assertHeaders(response, true)
      expect(await response.text()).not.toContain('private failure')
    },
  )
})

describe('Cloudflare 入口的项目闸门', () => {
  it('环境校验失败时钩子仍先执行，其响应按静态响应补安全头', async () => {
    mocks.checkEnv.mockReturnValue(new Response('Internal Server Error', { status: 500 }))
    mocks.projectGate.mockReturnValue(Response.redirect('https://example.test/about', 301))
    const response = await cloudflare.fetch(
      new Request('https://example.test/zh/about') as Parameters<typeof cloudflare.fetch>[0],
      {} as Cloudflare.Env,
      {} as ExecutionContext,
    )
    expect(response.status).toBe(301)
    expect(response.headers.get('location')).toBe('https://example.test/about')
    expect(mocks.projectGate).toHaveBeenCalledWith(
      expect.any(Request),
      expect.objectContaining({ envValid: false }),
    )
    assertHeaders(response, true)
    expect(mocks.start).not.toHaveBeenCalled()
  })
})

describe.each(['cloudflare', 'node'] as const)('%s 入口的 Server Function 守卫', (target) => {
  const call = (init?: RequestInit, path = '/_serverFn/abc123') => {
    const request = new Request(`https://example.test${path}`, init)
    return target === 'node'
      ? node.fetch(request)
      : cloudflare.fetch(
          request as Parameters<typeof cloudflare.fetch>[0],
          {} as Cloudflare.Env,
          {} as ExecutionContext,
        )
  }
  const fromClient = { 'x-tsr-serverFn': 'true', 'content-type': 'application/json' }
  /** 模拟框架：进入函数（经过全局函数中间件）后返回 result */
  const enterFunction = (result: Response) => async () => {
    markServerFnEntered()
    return result
  }

  it.each(['GET', 'HEAD'])('无框架头的 %s 回 400 且不进入框架', async (method) => {
    const response = await call({ method })
    expect(response.status).toBe(400)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(mocks.start).not.toHaveBeenCalled()
    assertHeaders(response, true)
  })

  it('带框架头的 GET 照常交给框架', async () => {
    mocks.start.mockImplementation(enterFunction(new Response('ok')))
    const response = await call({ headers: fromClient })
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('ok')
  })

  it('无框架头的 POST（无 JS 表单提交）照常交给框架', async () => {
    mocks.start.mockImplementation(enterFunction(new Response('ok')))
    const body = new FormData()
    body.set('name', 'value')
    const response = await call({ method: 'POST', body })
    expect(response.status).toBe(200)
    expect(mocks.start).toHaveBeenCalledOnce()
  })

  it('请求体解析失败（未进入函数）的 500 改回 400', async () => {
    mocks.start.mockResolvedValue(new Response('{"t":0}', { status: 500 }))
    const response = await call({ method: 'POST', headers: fromClient, body: '{}' })
    expect(response.status).toBe(400)
    expect(response.headers.get('cache-control')).toBe('no-store')
    assertHeaders(response, true)
  })

  it('函数自身报错的 500 保持不变', async () => {
    mocks.start.mockImplementation(enterFunction(new Response('{"t":0}', { status: 500 })))
    const response = await call({ method: 'POST', headers: fromClient, body: '{}' })
    expect(response.status).toBe(500)
  })

  it('页面请求的 500 不受影响，无框架头的页面 GET 照常', async () => {
    mocks.start.mockResolvedValue(new Response('boom', { status: 500 }))
    expect((await call(undefined, '/pricing')).status).toBe(500)
    mocks.start.mockResolvedValue(new Response('page'))
    expect((await call(undefined, '/pricing')).status).toBe(200)
  })
})

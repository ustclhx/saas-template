import { AppError } from '@saas/shared'
import { withLogContext } from '@saas/shared/log'
import { afterEach, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  wrap: vi.fn((_, handler) => handler),
  capture: vi.fn(),
  client: true,
}))
vi.mock('@sentry/cloudflare', () => ({
  withSentry: mocks.wrap,
  captureException: mocks.capture,
  getClient: () => (mocks.client ? {} : undefined),
}))

import { captureServerError, instrumentWeb, sentryOptions, webBeforeSend } from './sentry.ts'

afterEach(() => {
  vi.clearAllMocks()
  vi.unstubAllGlobals()
  mocks.client = true
})

it('真实 DSN 在本地也不包装或初始化 SDK，部署环境才启用', async () => {
  const fetch = vi.fn(() => Promise.resolve(new Response('ok')))
  const handler = instrumentWeb({ fetch })
  const request = new Request('https://app.test') as Parameters<typeof handler.fetch>[0]
  const ctx = {} as ExecutionContext
  await handler.fetch(
    request,
    { SENTRY_DSN: 'fixture', SENTRY_ENVIRONMENT: 'development' } as Cloudflare.Env,
    ctx,
  )
  await handler.fetch(request, { SENTRY_ENVIRONMENT: 'staging' } as Cloudflare.Env, ctx)
  expect(mocks.wrap).not.toHaveBeenCalled()
  await handler.fetch(
    request,
    { SENTRY_DSN: 'fixture', SENTRY_ENVIRONMENT: 'staging' } as Cloudflare.Env,
    ctx,
  )
  const smokeHandler = instrumentWeb({ fetch })
  await smokeHandler.fetch(
    request,
    { SENTRY_DSN: 'fixture', SENTRY_ENVIRONMENT: 'smoke' } as Cloudflare.Env,
    ctx,
  )
  expect(mocks.wrap).toHaveBeenCalledTimes(2)
  expect(fetch).toHaveBeenCalledTimes(4)
  vi.stubGlobal('__APP_VERSION__', 'full-deployment-sha')
  expect(sentryOptions({} as Cloudflare.Env)).toMatchObject({
    release: 'full-deployment-sha',
    dist: 'web',
    tracesSampleRate: 0,
  })
})

it('框架捕获的异常附当前请求身份，预期业务错误与本地错误不发送', () => {
  captureServerError(new AppError('DENIED', 'Denied', { status: 403 }))
  mocks.client = false
  captureServerError(new Error('local'))
  expect(mocks.capture).not.toHaveBeenCalled()
  mocks.client = true
  const error = new Error('unexpected server function error')
  withLogContext({ requestId: 'request-1', userId: 'user-1' }, () => captureServerError(error))
  expect(mocks.capture).toHaveBeenCalledWith(error, {
    tags: { requestId: 'request-1', userId: 'user-1', workspaceId: undefined },
  })
})

it('>=500 AppError 仍向 Cloudflare Sentry 上报', () => {
  const error = new AppError('CREDIT_STORAGE_FAILED', 'Internal credit failure', { status: 500 })
  captureServerError(error)
  expect(mocks.capture).toHaveBeenCalledWith(error, expect.any(Object))
})

it('上报前把 IndexNow 密钥文件地址换成模板，其他路径不变', () => {
  vi.stubGlobal('__APP_VERSION__', 'test')
  expect(sentryOptions({} as Cloudflare.Env).beforeSend).toBe(webBeforeSend)
  const key = 'fake0key0for0tests0123'
  const send = (path: string) =>
    webBeforeSend({
      type: undefined,
      transaction: `GET ${path}`,
      request: { method: 'GET', url: `https://own.example${path}?a=1` },
    })
  for (const path of [`/${key}.txt`, `/${key}.TXT`, `/zh/${key}.txt/`]) {
    const event = send(path)
    expect(JSON.stringify(event).toLowerCase()).not.toContain(key)
    expect(event.request?.url).toBe('https://own.example/{key}.txt')
    expect(event.transaction).toBe('GET /{key}.txt')
  }
  // 事务名带着查询串或片段时也要认出来，且不把它们带进上报
  for (const rest of ['?a=1', '#top', '/?token=x#y']) {
    const event = webBeforeSend({ type: undefined, transaction: `GET /${key}.txt${rest}` })
    expect(event.transaction, rest).toBe('GET /{key}.txt')
  }
  expect(webBeforeSend({ type: undefined, transaction: 'GET /a/b?token=x' }).transaction).toBe(
    'GET /a/b',
  )
  for (const path of ['/robots.txt', '/api/ai/chat']) {
    expect(send(path).request?.url).toBe(`https://own.example${path}`)
    expect(send(path).transaction).toBe(`GET ${path}`)
  }
})

import { describe, expect, it } from 'vitest'
import { guardServerFnCall, guardServerFnPath } from './server-fn-guard.ts'

const handled = (response: Response | undefined) => async () =>
  ({ response }) as { response: Response }

describe('guardServerFnCall', () => {
  it('原始调用（无框架头）的函数没有返回 Response 时回 400', async () => {
    const result = (await guardServerFnCall(handled(undefined))) as Response
    expect(result.status).toBe(400)
    expect(result.headers.get('cache-control')).toBe('no-store')
  })

  it.each([
    ['跳转', Response.redirect('https://example.test/login', 307)],
    [
      '函数或中间件报错的 500',
      new Response('{"t":0}', { status: 500, headers: { 'x-tss-serialized': 'true' } }),
    ],
    ['其他 500', new Response('Internal Server Error', { status: 500 })],
  ])('框架给出的 Response（%s）原样返回', async (_name, response) => {
    const result = await guardServerFnCall(handled(response))
    expect((result as { response: Response }).response).toBe(response)
  })
})

describe('guardServerFnCall 查函数失败', () => {
  const failing = (error: Error) => async () => {
    throw error
  }

  it.each([
    'Server function info not found for deadbeef',
    'Server function not accessible from client: deadbeef',
    'Invalid server function ID: deadbeef',
  ])('解析器表示没有这个函数（%s）时回 404 纯文本、不缓存', async (message) => {
    const result = (await guardServerFnCall(failing(new Error(message)))) as Response
    expect(result.status).toBe(404)
    expect(result.headers.get('cache-control')).toBe('no-store')
    expect(result.headers.get('content-type')).toContain('text/plain')
  })

  it.each([
    new Error('Server function module not resolved for abc'),
    new Error('Server function module export not resolved for serverFn ID: abc'),
    new TypeError('Failed to fetch dynamically imported module: /assets/fn.mjs'),
  ])('已登记函数的模块加载失败（%s）原样抛回，仍由外层回 5xx', async (error) => {
    await expect(guardServerFnCall(failing(error))).rejects.toBe(error)
  })
})

describe('guardServerFnPath', () => {
  const passed = new Response('framework')
  const guarded = guardServerFnPath(async () => passed)
  const call = (path: string) => guarded(new Request(`https://example.test${path}`))

  it.each([
    '/_serverFn/',
    '/_serverFn//',
    '/_serverFn//abc',
    '/%5FserverFn/',
    '/%5FserverFn//',
    '/_server%46n/',
  ])('函数 ID 为空（%s）时不交给框架，回 404', async (path) => {
    const response = await call(path)
    expect(response.status).toBe(404)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('content-type')).toContain('text/plain')
  })

  it.each(['/_serverFn/abc123', '/%5FserverFn/abc123', '/_serverFn', '/', '/app'])(
    '其他地址（%s）照常交给框架',
    async (path) => {
      expect(await call(path)).toBe(passed)
    },
  )
})

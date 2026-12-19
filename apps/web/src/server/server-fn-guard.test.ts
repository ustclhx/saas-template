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
  it('框架按 ID 查不到函数而抛错时回 404，不让外层转成 500', async () => {
    const result = (await guardServerFnCall(async () => {
      throw new Error('Server function info not found for deadbeef')
    })) as Response
    expect(result.status).toBe(404)
    expect(result.headers.get('cache-control')).toBe('no-store')
  })
})

describe('guardServerFnPath', () => {
  const passed = new Response('framework')
  const guarded = guardServerFnPath(async () => passed)
  const call = (path: string) => guarded(new Request(`https://example.test${path}`))

  it.each(['/_serverFn/', '/_serverFn//', '/_serverFn//abc'])(
    '函数 ID 为空（%s）时不交给框架，回 404',
    async (path) => {
      const response = await call(path)
      expect(response.status).toBe(404)
      expect(response.headers.get('cache-control')).toBe('no-store')
    },
  )

  it.each(['/_serverFn/abc123', '/_serverFn', '/', '/app'])(
    '其他地址（%s）照常交给框架',
    async (path) => {
      expect(await call(path)).toBe(passed)
    },
  )
})

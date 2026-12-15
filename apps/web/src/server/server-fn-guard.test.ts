import { describe, expect, it } from 'vitest'
import { guardServerFnCall } from './server-fn-guard.ts'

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

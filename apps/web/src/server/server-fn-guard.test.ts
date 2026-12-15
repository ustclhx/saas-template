import { describe, expect, it } from 'vitest'
import { guardServerFnCall, markServerFnEntered } from './server-fn-guard.ts'

// 模拟框架处理：entered 表示进入了全局函数中间件（请求体已解码）
const handled = (response: Response | undefined, entered: boolean) => async () => {
  if (entered) markServerFnEntered()
  return { response } as { response: Response }
}
const serialized500 = () =>
  new Response('{"t":0}', { status: 500, headers: { 'x-tss-serialized': 'true' } })

async function expectBadRequest(result: unknown) {
  expect(result).toBeInstanceOf(Response)
  const response = result as Response
  expect(response.status).toBe(400)
  expect(response.headers.get('cache-control')).toBe('no-store')
}

describe('guardServerFnCall', () => {
  it('原始调用（无框架头）的函数没有返回 Response 时回 400', async () => {
    await expectBadRequest(await guardServerFnCall(handled(undefined, true)))
  })

  it('原生表单返回 Response 或跳转时照常', async () => {
    const redirect = Response.redirect('https://example.test/login', 307)
    const result = await guardServerFnCall(handled(redirect, true))
    expect((result as { response: Response }).response).toBe(redirect)
  })

  it('请求体解码失败（未进入函数、框架序列化的 500）回 400', async () => {
    await expectBadRequest(await guardServerFnCall(handled(serialized500(), false)))
  })

  it('函数自身报错的 500 保持不变', async () => {
    const error = serialized500()
    const result = await guardServerFnCall(handled(error, true))
    expect((result as { response: Response }).response).toBe(error)
  })

  it('未进入函数但不是框架解码错误的 500（中间件等）保持不变', async () => {
    const error = new Response('Internal Server Error', { status: 500 })
    const result = await guardServerFnCall(handled(error, false))
    expect((result as { response: Response }).response).toBe(error)
  })

  it('标记只作用于本次调用', async () => {
    markServerFnEntered()
    await expectBadRequest(await guardServerFnCall(handled(serialized500(), false)))
  })
})

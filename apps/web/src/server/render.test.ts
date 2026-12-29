import { afterEach, describe, expect, it, vi } from 'vitest'

const handler = vi.hoisted(() => vi.fn())
vi.mock('@tanstack/react-start/server', () => ({ defaultStreamHandler: handler }))
vi.mock('../features/admin/unavailable.ts', () => ({
  isAdminUnavailable: (error: unknown) => error === 'admin-unavailable',
}))

import { renderPage } from './render.ts'

const capture = vi.fn()
const context = (...matches: object[]) =>
  ({ router: { stores: { matches: { get: () => matches } } } }) as unknown as Parameters<
    typeof renderPage
  >[0]
const html = (status = 200) =>
  new Response('<html>', {
    status,
    headers: { 'cache-control': 'public, s-maxage=60', 'x-page': 'yes' },
  })
const facts = (response: Response) => [
  response.status,
  response.headers.get('cache-control'),
  response.headers.get('x-page'),
]
afterEach(() => vi.clearAllMocks())

describe('出错的页面不留在任何缓存里', () => {
  it('正常页面原样返回；路由出错、整页出错都是 no-store', async () => {
    const page = html()
    handler.mockResolvedValueOnce(page)
    expect(await renderPage(context({ status: 'success' }), capture)).toBe(page)
    for (const [match, status, expected] of [
      [{ status: 'error', error: 'broken' }, 500, 500],
      [{ status: 'error', error: 'broken' }, 200, 200],
      [{ status: 'error', error: 'admin-unavailable' }, 500, 503],
      [{ status: 'success' }, 500, 500],
    ] as const) {
      handler.mockResolvedValueOnce(html(status))
      const result = await renderPage(context(match), capture)
      expect(facts(result as Response)).toEqual([expected, 'no-store', 'yes'])
    }
    expect(capture).toHaveBeenCalledTimes(2)
  })

  it('带流清理函数的结果保留清理函数', async () => {
    const dispose = vi.fn()
    handler.mockResolvedValueOnce({ response: html(500), dispose })
    const result = (await renderPage(
      context({ status: 'error', error: 'broken' }),
      capture,
    )) as unknown as { response: Response; dispose: () => void }
    expect(facts(result.response)).toEqual([500, 'no-store', 'yes'])
    expect(result.dispose).toBe(dispose)
  })
})

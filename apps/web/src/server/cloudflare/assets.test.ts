import { describe, expect, it, vi } from 'vitest'
import { staticAsset, staticFileResponse } from './assets.ts'

/** 只含给定文件的 ASSETS；与 html_handling 为 none 的静态层一样只按完整文件名查找 */
function assets(files: Record<string, () => Response>) {
  const fetch = vi.fn(
    async (request: Request) =>
      files[new URL(request.url).pathname]?.() ?? new Response('missing', { status: 404 }),
  )
  return { fetch } as unknown as Cloudflare.Env['ASSETS'] & { fetch: typeof fetch }
}
const get = (path: string, init?: RequestInit) => new Request(`https://a.example${path}`, init)

describe('预渲染页查找（前置 Worker 用）', () => {
  it('命中时返回页面，未命中返回 null', async () => {
    const pages = assets({ '/about.html': () => new Response('about') })
    expect(await (await staticAsset(get('/about'), pages))?.text()).toBe('about')
    expect(await staticAsset(get('/login'), pages)).toBeNull()
  })

  it('候选文件的地址被静态层跳转时不算命中，不转发；304 照常返回', async () => {
    const run = (status: number) =>
      staticAsset(
        get('/item'),
        assets({
          '/item.html': () => new Response(null, { status, headers: { location: '/item' } }),
        }),
      )
    for (const status of [301, 302, 307, 308]) expect(await run(status)).toBeNull()
    expect((await run(304))?.status).toBe(304)
  })
})

describe('主 Worker 的静态文件', () => {
  it('前置没有而主 Worker 有的脚本照常返回', async () => {
    const files = assets({ '/assets/new.js': () => new Response('new') })
    expect(await (await staticFileResponse(get('/assets/new.js'), files))?.text()).toBe('new')
  })

  it.each(['GET', 'HEAD', 'POST'])('%s 不存在的静态文件是不缓存的 404', async (method) => {
    const response = await staticFileResponse(get('/assets/old.js', { method }), assets({}))
    expect(response?.status).toBe(404)
    expect(response?.headers.get('cache-control')).toBe('no-store')
  })

  it('其他路径不查静态文件，交给页面处理', async () => {
    const files = assets({ '/about.html': () => new Response('about') })
    expect(await staticFileResponse(get('/about'), files)).toBeNull()
    expect(files.fetch).not.toHaveBeenCalled()
  })
})

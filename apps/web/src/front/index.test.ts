import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const project = vi.hoisted(() => ({ gateProjectRequest: vi.fn(), finalizeResponse: vi.fn() }))
vi.mock('./project.ts', () => project)
vi.stubGlobal('__FRONT_SECURITY__', {
  analyticsOrigin: 'https://stats.example',
  clarity: false,
  privatePaths: ['/app', '/register', '/zh/register'],
})
vi.stubGlobal('__FRONT_PROJECT__', { site: 'own' })
vi.stubGlobal('__APP_VERSION__', 'commit-sha')

import {
  FRONT_COMMIT_HEADER,
  FRONT_VERSION_HEADER,
  parseFrontVersion,
} from '../server/front-version.ts'
import type { FinalResponseContext, FrontEnv, ProjectFinalize, ProjectGate } from './contract.ts'
import front from './index.ts'
import { withResponseHeaders } from './response.ts'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/
const FILES: Record<string, string> = {
  '/index.html': '<script>home()</script>',
  '/about.html': 'about',
  '/sites/b/about.html': 'about-b',
  '/blog/%E6%8C%87%E5%8D%97.html': '中文',
  '/assets/app.js': 'app()',
  '/register.html': 'register',
  '/zh/register.html': 'register-zh',
}

const assets = vi.fn<(request: Request) => Promise<Response>>()
const main = vi.fn<(request: Request) => Promise<Response>>()
const waitUntil = vi.fn()

function call(url: string, init?: RequestInit) {
  const env = {
    ASSETS: { fetch: assets },
    MAIN: { fetch: main },
    CF_VERSION_METADATA: { id: 'worker-version' },
  }
  return front.fetch(
    new Request(url, init) as Parameters<typeof front.fetch>[0],
    env as unknown as Parameters<typeof front.fetch>[1],
    { waitUntil } as unknown as ExecutionContext,
  )
}
// 类型用例（pnpm typecheck）：项目保留的旧写法参数更少，仍要符合约定；index.ts 按约定调用由模板自带的两参数 project.ts 核对
;((_request: Request, _env: FrontEnv) => undefined) satisfies ProjectGate<FrontEnv>
;((
  _request: Request,
  response: Response,
  _context: Pick<FinalResponseContext<FrontEnv>, 'env' | 'waitUntil'>,
) => response) satisfies ProjectFinalize<FrontEnv>

/** 转给主 Worker 的请求 */
const sent = () => {
  const request = main.mock.calls[0]?.[0]
  if (!request) throw new Error('没有转给主 Worker')
  return request
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  project.gateProjectRequest.mockReturnValue(undefined)
  project.finalizeResponse.mockImplementation((_request, response) => response)
  main.mockImplementation(async () => new Response('main'))
  // html_handling 为 none：静态层只按完整文件名查找
  assets.mockImplementation(async (request) => {
    const body = FILES[new URL(request.url).pathname]
    if (body === undefined) return new Response('missing', { status: 404 })
    if (request.headers.get('if-none-match') === 'same')
      return new Response(null, { status: 304, headers: { etag: 'same' } })
    return new Response(request.method === 'HEAD' ? null : body, {
      headers: { 'content-type': 'text/html; charset=utf-8', etag: 'same' },
    })
  })
})
afterEach(() => vi.resetAllMocks())

describe('静态页', () => {
  it.each([
    ['https://a.example/', '<script>home()</script>'],
    ['https://a.example/about?utm=1', 'about'],
    ['https://a.example/blog/%E6%8C%87%E5%8D%97', '中文'],
  ])('%s 直接返回，不调用主 Worker，带安全头与新编号', async (url, body) => {
    const response = await call(url, { headers: { 'x-request-id': 'forged' } })
    expect(await response.text()).toBe(body)
    expect(main).not.toHaveBeenCalled()
    expect(response.headers.get('x-request-id')).toMatch(UUID)
    expect(response.headers.get('x-frame-options')).toBe('DENY')
    expect(response.headers.get('strict-transport-security')).toBeTruthy()
    const policy = response.headers.get('content-security-policy-report-only')
    expect(policy).toContain('https://stats.example')
    expect(policy?.includes("'sha256-")).toBe(body.startsWith('<script>'))
  })

  it.each([
    ['/about/', '/about'],
    ['/about.html?a=1', '/about?a=1'],
    ['/index.html', '/'],
    ['/about%2Ehtml', '/about'],
    ['/%61bout', '/about'],
  ])('%s 跳到规范地址 %s，不露出 .html', async (from, to) => {
    const response = await call(`https://a.example${from}`)
    expect(response.status).toBe(307)
    expect(response.headers.get('location')).toBe(to)
    expect(project.gateProjectRequest).toHaveBeenCalledOnce()
    // 两个钩子都拿得到构建时写入的公开配置
    expect(project.gateProjectRequest.mock.lastCall?.[2]).toEqual({ site: 'own' })
    expect(project.finalizeResponse.mock.lastCall?.[2]).toMatchObject({ config: { site: 'own' } })
  })

  it('私有路径的预渲染页与前置自己的出错响应带 noindex，其他页面不带；主 Worker 的响应由它自己加', async () => {
    const robots = async (path: string) =>
      (await call(`https://a.example${path}`)).headers.get('x-robots-tag')
    for (const path of ['/register', '/zh/register?redirect=%2Fapp'])
      expect(await robots(path), path).toBe('noindex, nofollow')
    main.mockRejectedValueOnce(new Error('down'))
    expect(await robots('/app/me')).toBe('noindex, nofollow')
    for (const path of ['/', '/about', '/register-tips'])
      expect(await robots(path), path).toBeNull()
  })

  it.each([
    ['GET', '/register.html', '/register'],
    ['HEAD', '/zh/register.html', '/zh/register'],
    ['GET', '/register/', '/register'],
    ['HEAD', '/%72egister', '/register'],
  ])('%s %s 跳到私有页 %s 的 307 也带 noindex', async (method, from, to) => {
    const response = await call(`https://a.example${from}`, { method })
    expect([response.status, response.headers.get('location')]).toEqual([307, to])
    expect(response.headers.get('x-robots-tag')).toBe('noindex, nofollow')
  })

  it('HEAD 与 304 照常返回，304 不附新的内容安全策略', async () => {
    expect((await call('https://a.example/about', { method: 'HEAD' })).status).toBe(200)
    const cached = await call('https://a.example/about', { headers: { 'if-none-match': 'same' } })
    expect(cached.status).toBe(304)
    expect(cached.headers.has('content-security-policy-report-only')).toBe(false)
    expect(main).not.toHaveBeenCalled()
  })
})

describe('项目闸门', () => {
  it('返回 Response 时直接采用，补安全头，不查静态文件与主 Worker', async () => {
    project.gateProjectRequest.mockReturnValue(Response.redirect('https://a.example/about', 301))
    const response = await call('https://www.a.example/about')
    expect(response.status).toBe(301)
    expect(response.headers.get('location')).toBe('https://a.example/about')
    expect(response.headers.get('x-frame-options')).toBe('DENY')
    expect(assets).not.toHaveBeenCalled()
    expect(main).not.toHaveBeenCalled()
  })

  it('返回 Request 时只用于查找静态文件，未命中转发原始请求', async () => {
    project.gateProjectRequest.mockImplementation((request: Request) => {
      const url = new URL(request.url)
      url.pathname = `/sites/b${url.pathname}`
      return new Request(url, request)
    })
    expect(await (await call('https://b.example/about')).text()).toBe('about-b')
    expect(await (await call('https://b.example/login')).text()).toBe('main')
    expect(sent().url).toBe('https://b.example/login')
  })

  it('抛错时返回带编号、不缓存的 500，不含错误详情', async () => {
    project.gateProjectRequest.mockRejectedValue(new Error('private detail'))
    const response = await call('https://a.example/about')
    expect(response.status).toBe(500)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('x-request-id')).toMatch(UUID)
    expect(await response.text()).not.toContain('private')
  })
})

describe('静态目录', () => {
  it('前置没有的文件转给主 Worker，不过闸门', async () => {
    main.mockResolvedValue(new Response('new-script'))
    expect(await (await call('https://a.example/assets/new.js')).text()).toBe('new-script')
    expect(project.gateProjectRequest).not.toHaveBeenCalled()
    expect(sent().url).toBe('https://a.example/assets/new.js')
  })

  it('转义写法跳到规范地址', async () => {
    const response = await call('https://a.example/%61ssets/app.js')
    expect([response.status, response.headers.get('location')]).toEqual([307, '/assets/app.js'])
  })
})

describe('转发', () => {
  it('只改两个内部头，方法、地址、请求体、Cookie、来源与签名不变', async () => {
    const headers = {
      'cf-connecting-ip': '203.0.113.7',
      'content-type': 'application/json',
      cookie: 'a=1; b=2',
      origin: 'https://a.example',
      'stripe-signature': 't=1,v1=abc',
    }
    const body = '{"a": 1,\n  "中文": "😀"}'
    await call('https://a.example/about?x=%2F&y=1', {
      method: 'POST',
      body,
      headers: { ...headers, 'x-request-id': 'forged', [FRONT_VERSION_HEADER]: 'forged' },
    })
    expect(assets).not.toHaveBeenCalled()
    const request = sent()
    expect([request.method, request.url]).toEqual(['POST', 'https://a.example/about?x=%2F&y=1'])
    const {
      'x-request-id': requestId,
      [FRONT_VERSION_HEADER]: version,
      ...rest
    } = Object.fromEntries(request.headers)
    expect(rest).toEqual(headers)
    expect(requestId).toMatch(UUID)
    expect(parseFrontVersion(version ?? null)).toEqual({
      version: 'commit-sha',
      workerVersionId: 'worker-version',
    })
    expect(await request.text()).toBe(body)
  })

  it('主 Worker 的响应原样返回：重定向、多个 Cookie 与已有安全头不变', async () => {
    const headers = new Headers({ location: '/app', 'content-security-policy-report-only': 'x' })
    headers.append('set-cookie', 'a=1')
    headers.append('set-cookie', 'b=2')
    const upstream = new Response(null, { status: 302, headers })
    main.mockResolvedValue(upstream)
    expect(await call('https://a.example/login')).toBe(upstream)
  })

  it('WebSocket 升级不查静态文件，101 响应不经最终响应钩子', async () => {
    const upgraded = { status: 101 } as Response
    main.mockResolvedValue(upgraded)
    const response = await call('https://a.example/agents/x', { headers: { upgrade: 'websocket' } })
    expect(response).toBe(upgraded)
    expect(assets).not.toHaveBeenCalled()
    expect(project.finalizeResponse).not.toHaveBeenCalled()
  })

  it('主 Worker 调用失败：动态请求返回带编号、不缓存的 503，静态页照常', async () => {
    main.mockRejectedValue(new Error('private detail'))
    const response = await call('https://a.example/login')
    expect(response.status).toBe(503)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('x-request-id')).toMatch(UUID)
    expect(await response.text()).not.toContain('private')
    expect((await call('https://a.example/')).status).toBe(200)
  })
})

describe('健康接口的前置标识', () => {
  const health = 'https://a.example/api/health'
  const forged = { headers: { [FRONT_COMMIT_HEADER]: 'forged' } }

  it.each([200, 502, 503])(
    '主 Worker 回 %i 时带前置提交，覆盖同名值，状态与正文不变',
    async (status) => {
      main.mockResolvedValue(new Response('body', { status, headers: forged.headers }))
      const response = await call(health, forged)
      expect(response.headers.get(FRONT_COMMIT_HEADER)).toBe('commit-sha')
      expect([response.status, await response.text()]).toEqual([status, 'body'])
    },
  )

  it('主 Worker 调不通、闸门跳转、项目钩子改写时也带，一律不缓存', async () => {
    const commit = async (url = health) => {
      const { headers } = await call(url, forged)
      expect(headers.get('cache-control')).toBe('no-store')
      return headers.get(FRONT_COMMIT_HEADER)
    }
    main.mockRejectedValue(new Error('down'))
    expect(await commit()).toBe('commit-sha')
    project.finalizeResponse.mockImplementation((_request, response) =>
      withResponseHeaders(response, {
        [FRONT_COMMIT_HEADER]: 'hook',
        'cache-control': 'public, max-age=60',
      }),
    )
    expect(await commit()).toBe('commit-sha')
    project.gateProjectRequest.mockReturnValue(Response.redirect(health, 301))
    expect(await commit('https://www.a.example/api/health')).toBe('commit-sha')
  })

  it.each<[string, () => void]>([
    ['闸门抛错', () => project.gateProjectRequest.mockRejectedValue(new Error('gate'))],
    [
      '闸门自己给 500',
      () =>
        project.gateProjectRequest.mockReturnValue(
          new Response('x', { status: 500, headers: forged.headers }),
        ),
    ],
    ['静态查找抛错', () => assets.mockRejectedValue(new Error('assets'))],
    [
      '项目钩子把正常响应改成 500',
      () => project.finalizeResponse.mockReturnValue(new Response('x', { status: 500 })),
    ],
  ])('前置自己出错时不带，也不缓存：%s', async (_name, fail) => {
    fail()
    const response = await call(health, forged)
    expect(response.status).toBe(500)
    expect(response.headers.has(FRONT_COMMIT_HEADER)).toBe(false)
    expect(response.headers.get('cache-control')).toBe('no-store')
  })

  it('其他地址不带', async () => {
    for (const path of ['/', '/login', '/api/health/x'])
      expect((await call(`https://a.example${path}`)).headers.has(FRONT_COMMIT_HEADER)).toBe(false)
  })
})

describe('最终响应钩子', () => {
  it('静态页、闸门与动态响应各调用一次，能读到最终状态码并登记后台工作', async () => {
    const report = Promise.resolve()
    project.finalizeResponse.mockImplementation((_request, response, { waitUntil: later }) => {
      later(report)
      return withResponseHeaders(response, { 'x-robots-tag': 'noindex' })
    })
    main.mockResolvedValue(new Response('none', { status: 404 }))
    const statuses: number[] = []
    for (const path of ['/', '/none']) {
      const response = await call(`https://a.example${path}`)
      statuses.push(response.status)
      expect(response.headers.get('x-robots-tag')).toBe('noindex')
    }
    project.gateProjectRequest.mockReturnValue(Response.redirect('https://a.example/', 301))
    expect((await call('https://www.a.example/')).headers.get('x-robots-tag')).toBe('noindex')
    expect(statuses).toEqual([200, 404])
    expect(waitUntil).toHaveBeenCalledTimes(3)
  })

  it('改响应头保留状态、状态文字、跳转地址与全部 Cookie', async () => {
    project.finalizeResponse.mockImplementation((_request, response) =>
      withResponseHeaders(response, { 'x-robots-tag': 'noindex' }),
    )
    for (const [status, statusText, body] of [
      [302, 'Found', null],
      [404, 'Nothing Here', 'none'],
      [304, 'Not Modified', null],
    ] as const) {
      const headers = new Headers({ location: '/app', 'x-robots-tag': 'all' })
      headers.append('set-cookie', 'a=1; HttpOnly')
      headers.append('set-cookie', 'b=2; HttpOnly')
      main.mockResolvedValue(new Response(body, { status, statusText, headers }))
      const response = await call('https://a.example/login')
      expect([response.status, response.statusText]).toEqual([status, statusText])
      expect(response.headers.get('location')).toBe('/app')
      expect(response.headers.get('x-robots-tag')).toBe('noindex')
      expect(response.headers.getSetCookie()).toEqual(['a=1; HttpOnly', 'b=2; HttpOnly'])
      expect(await response.text()).toBe(body ?? '')
    }
  })

  it('出错时返回原响应', async () => {
    project.finalizeResponse.mockRejectedValue(new Error('hook'))
    expect(await (await call('https://a.example/login')).text()).toBe('main')
    expect((await call('https://a.example/about')).status).toBe(200)
  })
})

describe('错误日志', () => {
  const steps: [string, (error: unknown) => void][] = [
    ['front.gate_failed', (error) => project.gateProjectRequest.mockRejectedValue(error)],
    ['front.static_failed', (error) => assets.mockRejectedValue(error)],
    ['front.main_unavailable', (error) => main.mockRejectedValue(error)],
    ['front.finalize_failed', (error) => project.finalizeResponse.mockRejectedValue(error)],
    [
      'front.background_failed',
      (error) =>
        project.finalizeResponse.mockImplementation((_request, response, context) => {
          context.waitUntil(Promise.reject(error))
          return response
        }),
    ],
  ]
  async function logged() {
    await call('https://a.example/login?code=MARK-url')
    await Promise.all(waitUntil.mock.calls.map(([promise]) => promise))
    const lines = vi.mocked(console.error).mock.calls.map(([line]) => String(line))
    expect(lines).toHaveLength(1)
    expect(lines[0]).not.toContain('MARK')
    return JSON.parse(lines[0] ?? '')
  }

  it.each(steps)('%s 只有事件名与错误类型，不含异常正文、cause 与堆栈', async (event, fail) => {
    const error = new TypeError('MARK-message?token=1', { cause: new Error('MARK-cause') })
    error.stack = 'TypeError: other\n    at probe (MARK-stack.js:1:2)'
    fail(error)
    const entry = await logged()
    expect(entry).toMatchObject({ event, errorType: 'TypeError', requestId: expect.any(String) })
    for (const key of ['message', 'cause', 'stack', 'error']) expect(entry).not.toHaveProperty(key)
  })

  it.each([
    ['string', 'MARK-thrown'],
    [Error.name, Object.assign(new Error('x'), { name: 'MARK name?token=1' })],
  ])('不是 Error 或名字不合格式时类型记为 %s', async (errorType, error) => {
    main.mockRejectedValue(error)
    expect(await logged()).toMatchObject({ errorType })
  })
})

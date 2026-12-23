import { AppError } from '@saas/shared'
import { afterEach, describe, expect, it, vi } from 'vitest'

// Worker 入口的静态路径：响应头与入口瘦身（动态处理改为按需加载）之前逐字一致，
// 静态命中不加载动态处理模块；动态模块的共享初始化失败时返回 500 并记日志，下一个请求重试初始化。
// 模块求值失败在同一隔离环境内不能恢复，见 entry-workerd.test.ts（原生 workerd，不用可重复执行的模拟工厂）。
const mocks = vi.hoisted(() => ({
  loads: 0,
  setups: 0,
  setupError: undefined as unknown,
  envValid: false,
  handle: vi.fn(async () => new Response('dynamic', { status: 200 })),
}))
vi.mock('@saas/platform/cloudflare/request-metadata', () => ({
  createCloudflareRequestMetadata: () => ({ requestId: 'entry-request', clientIp: null }),
}))
vi.mock('./dynamic.ts', () => {
  mocks.loads += 1
  return {
    setupDynamic: () => {
      mocks.setups += 1
      if (mocks.setupError) throw mocks.setupError
    },
    handleDynamicRequest: mocks.handle,
  }
})
// 项目闸门：/s/<令牌> 直接跳转（衍生站分享页的常见写法），其余不处理
vi.mock('../project-gate.ts', () => ({
  staticFirst: true,
  gateProjectRequest: (request: Request) =>
    new URL(request.url).pathname.startsWith('/s/')
      ? Response.redirect('https://example.test/', 302)
      : undefined,
}))

// 只看加载行为的用例把环境校验视为通过
vi.mock('./env.ts', async (original) => {
  const actual = await original<typeof import('./env.ts')>()
  return { ...actual, checkEnv: (env: unknown) => (mocks.envValid ? null : actual.checkEnv(env)) }
})

import entry from '../../server.ts'

const HTML_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'public, max-age=0, must-revalidate',
  etag: '"html-etag"',
}

/** 预渲染页带一段内联脚本（CSP 按其哈希放行）；其余为走入口的非 /assets/* 文件 */
const STATIC: Record<string, { body: string; headers: Record<string, string> }> = {
  '/': {
    body: '<!doctype html><title>home</title><script>window.__home=1</script>',
    headers: HTML_HEADERS,
  },
  '/about': {
    body: '<!doctype html><title>about</title><script>window.__about=1</script>',
    headers: HTML_HEADERS,
  },
  '/robots.txt': {
    body: 'User-agent: *\nAllow: /\n',
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=0' },
  },
  '/sitemap.xml': {
    body: '<?xml version="1.0"?><urlset/>',
    headers: { 'content-type': 'application/xml', 'cache-control': 'public, max-age=0' },
  },
  '/favicon.ico': {
    body: 'ico',
    headers: { 'content-type': 'image/x-icon', 'cache-control': 'public, max-age=86400' },
  },
}

/** 衍生站开启单页回退（assets.not_found_handling = single-page-application）时，未知路径也返回 index.html 与 200 */
const SPA_PREFIX = '/w/'

const assets = {
  fetch: async (request: Request) => {
    const path = new URL(request.url).pathname
    const hit = STATIC[path.startsWith(SPA_PREFIX) ? '/' : path]
    return hit
      ? new Response(hit.body, { headers: hit.headers })
      : new Response('Not found', { status: 404 })
  },
}

/** 环境校验失败（只有 ASSETS 等少量绑定）：静态页照常返回（staticFirst），动态请求 500 */
const env = {
  ASSETS: assets,
  R2_ACCOUNT_ID: 'r2-account',
  SENTRY_DSN: 'https://public@o1.ingest.sentry.io/1',
} as unknown as Cloudflare.Env

const call = (path: string) =>
  entry.fetch(
    new Request(`https://example.test${path}`) as Parameters<typeof entry.fetch>[0],
    env,
    { waitUntil: () => undefined } as unknown as ExecutionContext,
  )

afterEach(() => {
  mocks.setupError = undefined
  mocks.envValid = false
  vi.restoreAllMocks()
})

describe('Worker 入口的静态路径', () => {
  it('静态命中的响应头与改造前逐字一致，且不加载动态处理模块', async () => {
    const headers: Record<string, Record<string, string>> = {}
    for (const path of Object.keys(STATIC)) {
      const response = await call(path)
      expect(response.status, path).toBe(200)
      expect(await response.text(), path).toBe(STATIC[path]?.body)
      headers[path] = Object.fromEntries(response.headers)
    }
    expect(mocks.loads).toBe(0)
    // 快照取自改造前的入口（同一用例在 main 上运行的结果），改动入口后必须逐字一致
    expect(headers).toMatchInlineSnapshot(`
      {
        "/": {
          "cache-control": "public, max-age=0, must-revalidate",
          "content-security-policy-report-only": "default-src 'self'; script-src 'self' 'sha256-glyh/dJiK+DXH0ohQKOMFwAB7/EkZAiw+vczBPQyjI8=' https://challenges.cloudflare.com; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self' data:; connect-src 'self' https://challenges.cloudflare.com https://o1.ingest.sentry.io; frame-src https://challenges.cloudflare.com; form-action 'self' https://checkout.stripe.com https://billing.stripe.com; object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
          "content-type": "text/html; charset=utf-8",
          "etag": ""html-etag"",
          "referrer-policy": "strict-origin-when-cross-origin",
          "strict-transport-security": "max-age=31536000; includeSubDomains",
          "x-content-type-options": "nosniff",
          "x-frame-options": "DENY",
          "x-request-id": "entry-request",
        },
        "/about": {
          "cache-control": "public, max-age=0, must-revalidate",
          "content-security-policy-report-only": "default-src 'self'; script-src 'self' 'sha256-ie0Dub3u2UcWORlW9oUFT133BmFoPzkrDCTen7Jm1qQ=' https://challenges.cloudflare.com; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self' data:; connect-src 'self' https://challenges.cloudflare.com https://o1.ingest.sentry.io; frame-src https://challenges.cloudflare.com; form-action 'self' https://checkout.stripe.com https://billing.stripe.com; object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
          "content-type": "text/html; charset=utf-8",
          "etag": ""html-etag"",
          "referrer-policy": "strict-origin-when-cross-origin",
          "strict-transport-security": "max-age=31536000; includeSubDomains",
          "x-content-type-options": "nosniff",
          "x-frame-options": "DENY",
          "x-request-id": "entry-request",
        },
        "/favicon.ico": {
          "cache-control": "public, max-age=86400",
          "content-security-policy-report-only": "default-src 'self'; script-src 'self' https://challenges.cloudflare.com; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self' data:; connect-src 'self' https://challenges.cloudflare.com https://o1.ingest.sentry.io; frame-src https://challenges.cloudflare.com; form-action 'self' https://checkout.stripe.com https://billing.stripe.com; object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
          "content-type": "image/x-icon",
          "referrer-policy": "strict-origin-when-cross-origin",
          "strict-transport-security": "max-age=31536000; includeSubDomains",
          "x-content-type-options": "nosniff",
          "x-frame-options": "DENY",
          "x-request-id": "entry-request",
        },
        "/robots.txt": {
          "cache-control": "public, max-age=0",
          "content-security-policy-report-only": "default-src 'self'; script-src 'self' https://challenges.cloudflare.com; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self' data:; connect-src 'self' https://challenges.cloudflare.com https://o1.ingest.sentry.io; frame-src https://challenges.cloudflare.com; form-action 'self' https://checkout.stripe.com https://billing.stripe.com; object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
          "content-type": "text/plain; charset=utf-8",
          "referrer-policy": "strict-origin-when-cross-origin",
          "strict-transport-security": "max-age=31536000; includeSubDomains",
          "x-content-type-options": "nosniff",
          "x-frame-options": "DENY",
          "x-request-id": "entry-request",
        },
        "/sitemap.xml": {
          "cache-control": "public, max-age=0",
          "content-security-policy-report-only": "default-src 'self'; script-src 'self' https://challenges.cloudflare.com; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self' data:; connect-src 'self' https://challenges.cloudflare.com https://o1.ingest.sentry.io; frame-src https://challenges.cloudflare.com; form-action 'self' https://checkout.stripe.com https://billing.stripe.com; object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
          "content-type": "application/xml",
          "referrer-policy": "strict-origin-when-cross-origin",
          "strict-transport-security": "max-age=31536000; includeSubDomains",
          "x-content-type-options": "nosniff",
          "x-frame-options": "DENY",
          "x-request-id": "entry-request",
        },
      }
    `)
  })

  const staticLines = (calls: unknown[][]) =>
    calls
      .map(([value]) => JSON.parse(String(value)))
      .filter((entry) => entry.event === 'http.static')

  it('静态命中输出一行 http.static，只有状态、首次调用标志与分段计时，不记地址', async () => {
    const info = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    await call('/about?token=secret')
    const [line, ...rest] = staticLines(info.mock.calls)
    expect(rest).toEqual([])
    expect(line).toMatchObject({
      status: 200,
      coldStart: expect.any(Boolean),
      assetMs: expect.any(Number),
      headersMs: expect.any(Number),
    })
    for (const key of ['path', 'url', 'method', 'source']) expect(line).not.toHaveProperty(key)
    expect(JSON.stringify(info.mock.calls)).not.toMatch(/\/about|secret/)
  })

  it('单页回退返回 index.html 时，日志不出现请求路径', async () => {
    const info = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const response = await call(`${SPA_PREFIX}share-token-123`)
    expect(response.status).toBe(200)
    expect(await response.text()).toBe(STATIC['/']?.body)
    const [line] = staticLines(info.mock.calls)
    expect(line).toMatchObject({ status: 200 })
    expect(line).not.toHaveProperty('path')
    expect(JSON.stringify(info.mock.calls)).not.toContain('share-token')
  })

  it('项目闸门直接返回的响应同样不记带令牌的原始路径', async () => {
    const info = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const response = await call('/s/share-token-123')
    expect(response.status).toBe(302)
    const [line] = staticLines(info.mock.calls)
    expect(line).toMatchObject({ status: 302 })
    expect(line).not.toHaveProperty('path')
    expect(JSON.stringify(info.mock.calls)).not.toContain('share-token')
  })
})

describe('Worker 入口的动态路径', () => {
  it('环境校验失败时动态请求 500，不加载动态处理模块', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const response = await call('/login')
    expect(response.status).toBe(500)
    expect(mocks.loads).toBe(0)
  })

  it('共享初始化失败时一律 500（即使抛的是 4xx AppError）并记日志，下一个请求重试初始化', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    mocks.envValid = true
    mocks.setupError = new AppError('NOT_FOUND', 'Agent not found', { status: 404 })
    const failed = await call('/login')
    expect(failed.status).toBe(500)
    expect(failed.headers.get('x-request-id')).toBe('entry-request')
    const events = error.mock.calls.map(([value]) => JSON.parse(String(value)).event)
    expect(events).toContain('http.dynamic_load_failed')
    expect(events).not.toContain('http.unhandled')

    mocks.setupError = undefined
    const recovered = await call('/login')
    expect(recovered.status).toBe(200)
    expect(await recovered.text()).toBe('dynamic')
    expect(mocks.setups).toBe(2)
    // 成功后只缓存结果，不再初始化
    await call('/login')
    expect(mocks.setups).toBe(2)
    expect(mocks.handle).toHaveBeenCalledWith(
      expect.any(Request),
      env,
      expect.anything(),
      expect.objectContaining({ requestId: 'entry-request' }),
      expect.objectContaining({ assetMs: expect.any(Number), loadMs: expect.any(Number) }),
    )
  })
})

import { createServer, type Server, type Socket } from 'node:net'
import { parseAuthEnv } from '@saas/auth'
import { createDb } from '@saas/db'
import type { KeyValueStore } from '@saas/platform'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { examplePricingCatalog } from '../../../scripts/pricing-snapshot.ts'

// 冷库回归（模板 0.22.0）：业务库与公开查询都接上「接受连接但不握手」的本机端口，
// 跑真实的根布局与定价目录读取（真实 server function 处理函数、数据库驱动和认证），
// 匿名与带有效签名会话两种请求都要在截止时间附近返回，不能整页等数据库。

vi.mock('@tanstack/react-start', async (original) => {
  const actual = await original<typeof import('@tanstack/react-start')>()
  const createServerFn = () => {
    const builder = {
      middleware: () => builder,
      inputValidator: () => builder,
      validator: () => builder,
      handler: (handle: (options: unknown) => unknown) => (options?: unknown) =>
        handle(options ?? {}),
    }
    return builder
  }
  return { ...actual, createServerFn }
})
const state = vi.hoisted(() => ({
  runtime: undefined as unknown,
  request: new Request('https://app.example/'),
  setHeader: vi.fn(),
}))
vi.mock('@tanstack/react-start/server', async (original) => ({
  ...(await original<typeof import('@tanstack/react-start/server')>()),
  getRequest: () => state.request,
  setResponseHeader: state.setHeader,
}))
vi.mock('../../server/runtime.ts', async (original) => ({
  ...(await original<typeof import('../../server/runtime.ts')>()),
  getWebRuntime: () => state.runtime,
}))
vi.mock('@saas/shared/log', () => ({ log: { warn: vi.fn(), error: vi.fn(), info: vi.fn() } }))
vi.stubGlobal('__PRICING_SNAPSHOT__', examplePricingCatalog())

import { publicReadFunctionId } from '../../../scripts/public-read-function-ids.ts'
import { getLocale } from '../../paraglide/runtime.js'
import { Route as RootRoute } from '../../routes/__root.tsx'
import { createWebAuth } from '../../server/auth.ts'
import { OPTIONAL_READ_DEADLINE_MS } from '../../server/optional-read.ts'
import { publicRead } from '../../server/public-read.ts'
import { templateConfig } from '../../server/template-config.ts'
import { localizeRequest } from '../i18n/request.server.ts'
import { getMarketingPricing } from '../marketing/pricing.functions.ts'
import { CATALOG_WAIT_MS } from '../marketing/pricing-cache.server.ts'

const SECRET = 'root-loader-deadline-secret-0123456789abcdef'
const sockets = new Set<Socket>()
let server: Server
let port = 0
/** 挂起端口收到的数据库连接数：连接即会唤醒冷库 */
let connections = 0
const hangingDb = () =>
  createDb(`postgres://app:app@127.0.0.1:${port}/db`, { connect_timeout: 30, max: 2 })

beforeAll(async () => {
  server = createServer((socket) => {
    // 接受连接，不回 Postgres 握手：与冷库或网络挂起时的表现相同
    connections++
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  port = typeof address === 'object' && address ? address.port : 0
})

afterAll(async () => {
  for (const socket of sockets) socket.destroy()
  await new Promise((resolve) => server.close(resolve))
})

/** 共享缓存为空（新部署、缓存过期）；写入成功 */
const emptyCache = (): KeyValueStore =>
  ({
    get: vi.fn(async () => null),
    put: vi.fn(async () => undefined),
    delete: vi.fn(async () => undefined),
  }) as unknown as KeyValueStore

let background: Promise<unknown>[]
beforeEach(() => {
  background = []
  const db = hangingDb()
  const config = {
    APP_URL: 'https://app.example',
    BETTER_AUTH_SECRET: SECRET,
    TURNSTILE_SECRET_KEY: '1x0000000000000000000000000000000AA',
    GOOGLE_CLIENT_ID: 'test',
    GOOGLE_CLIENT_SECRET: 'test',
    GITHUB_CLIENT_ID: 'test',
    GITHUB_CLIENT_SECRET: 'test',
  }
  state.runtime = {
    config: parseAuthEnv(config, templateConfig),
    db,
    publicDb: db,
    cache: emptyCache(),
    background: { waitUntil: (task: Promise<unknown>) => background.push(task) },
    auth: createWebAuth(config, db, { sendEmail: async () => {} }),
  }
})

/** 与 Better Auth 相同格式的签名会话 Cookie：验签通过后才会去数据库查会话 */
async function sessionCookie() {
  const { auth } = state.runtime as { auth: Awaited<ReturnType<typeof createWebAuth>> }
  const context = await auth.$context
  const token = 'session-token-for-hanging-db'
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(context.secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const signature = new Uint8Array(
    await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(token)),
  )
  const value = `${token}.${btoa(String.fromCharCode(...signature))}`
  return `${context.authCookies.sessionToken.name}=${encodeURIComponent(value)}`
}

async function timed<T>(run: () => Promise<T>) {
  const started = performance.now()
  const value = await run()
  return { value, ms: performance.now() - started }
}

// 截止时间加上调度与驱动开销的余量；修复前根加载会一直等到驱动连接超时（这里设为 30 秒）
const LIMIT_MS = OPTIONAL_READ_DEADLINE_MS + 700
const loadRoot = (pathname = '/s/share-id') =>
  (
    RootRoute.options.loader as unknown as (options: {
      location: { pathname: string }
    }) => Promise<Record<string, unknown>>
  )({ location: { pathname } })
/** 手上没有任何目录时，定价页的加载最多等这么久（pricing-cache.server.ts） */
const PRICING_LIMIT_MS = CATALOG_WAIT_MS + 700
/** 服务端读取目录：定价页的加载 */
const loadPricing = async (): Promise<unknown> => getMarketingPricing()

describe('数据库挂起时公开页的根布局与定价加载按时返回', () => {
  it('匿名请求：公告超时按「暂未读到」返回并交给后台继续', async () => {
    state.request = new Request('https://app.example/s/share-id')
    const [root, pricing] = await Promise.all([timed(() => loadRoot()), timed(loadPricing)])
    expect(root.ms).toBeLessThan(LIMIT_MS)
    expect(pricing.ms).toBeLessThan(PRICING_LIMIT_MS)
    expect(root.value).toMatchObject({ announcement: null })
    // 构建快照的金额与可买状态未确认，不下发
    expect(pricing.value).toMatchObject({ plans: [], prices: [], snapshot: true })
    // 没有价格的页面不留在边缘或浏览器缓存里
    expect(state.setHeader).toHaveBeenCalledWith('cache-control', 'no-store')
    // 公告读取与目录刷新都在后台继续
    expect(background.length).toBeGreaterThanOrEqual(2)
  })

  it('带有效签名会话：根加载不读会话，加载数据与匿名请求相同（会进入可共享缓存的公开页 HTML）', async () => {
    state.request = new Request('https://app.example/s/share-id')
    const anonymous = await loadRoot()
    state.request = new Request('https://app.example/s/share-id', {
      headers: { cookie: await sessionCookie() },
    })
    const [root, pricing] = await Promise.all([timed(() => loadRoot()), timed(loadPricing)])
    expect(root.ms).toBeLessThan(LIMIT_MS)
    expect(pricing.ms).toBeLessThan(PRICING_LIMIT_MS)
    expect(root.value).toEqual(anonymous)
    expect(Object.keys(root.value).sort()).toEqual(['announcement', 'appUrl', 'plausible'])
  })
})

describe('定价页不让爬虫唤醒数据库', () => {
  // 语言前缀在路由器里已去掉，两种语言走到根加载时都是 /pricing
  it.each(['/pricing', '/zh/pricing'])(
    '%s：目录已在共享缓存、公告缓存为空时，匿名打开不连接数据库',
    async (path) => {
      state.request = new Request(`https://app.example${path}`)
      const { createPricingCache } = await import('../marketing/pricing-cache.server.ts')
      const catalog = examplePricingCatalog()
      const runtime = state.runtime as Parameters<
        ReturnType<typeof createPricingCache>['read']
      >[0] & { cache: { get: ReturnType<typeof vi.fn> } }
      runtime.cache.get.mockImplementation(async (key: string) =>
        key.startsWith('pricing:') ? { catalog, fetchedAt: Date.now() - 59 * 60_000 } : null,
      )
      const before = connections
      const [root, priced] = await Promise.all([
        loadRoot('/pricing'),
        createPricingCache().read(runtime, { plans: [], prices: [] }),
      ])
      expect(root.announcement).toBeNull()
      expect(priced).toBe(catalog)
      await Promise.all(background)
      expect(background).toHaveLength(0)
      expect(connections - before).toBe(0)
    },
  )
})

describe('数据库挂起时带会话的 server function 请求不被语言中间件卡住', () => {
  // 走 server.ts 在所有 server function 前面的同一个 HTTP 中间件（localizeRequest），用真实认证和挂起的数据库，
  // 处理函数是真实的定价读取（cachedOnly 快重读）。公开读取的请求头取自真实的 publicRead 客户端中间件，函数 ID 是构建时登记的定价读取 ID（scripts/public-read-function-ids.ts）。
  const publicReadHeaders = async () => {
    const client = (
      publicRead as unknown as {
        options: { client: (o: { next: (ctx: unknown) => unknown }) => Promise<unknown> }
      }
    ).options.client
    const { headers } = (await client({ next: (ctx) => ctx })) as {
      headers: Record<string, string>
    }
    return headers
  }
  const serverFn = async (headers: Record<string, string>, handle?: () => Promise<Response>) => {
    const runtime = state.runtime as Parameters<typeof localizeRequest>[1]
    const request = new Request(
      `https://app.example/_serverFn/${publicReadFunctionId('src/features/marketing/pricing.functions.ts', 'getMarketingPricing')}`,
      {
        headers: { cookie: await sessionCookie(), 'x-tsr-serverfn': 'true', ...headers },
      },
    )
    return timed(() =>
      localizeRequest(request, runtime, handle ?? (async () => new Response(getLocale()))),
    )
  }
  const quickReread = async () =>
    Response.json(await getMarketingPricing({ data: { cachedOnly: true } } as never))

  it.each([
    ['有同源 Referer', { referer: 'https://app.example/zh/pricing' }],
    ['没有 Referer', {}],
  ])('公开读取（定价快重读）%s：不连接数据库，按时返回', async (_name, headers) => {
    const before = connections
    const { value, ms } = await serverFn(
      { ...(await publicReadHeaders()), ...headers },
      quickReread,
    )
    expect(ms).toBeLessThan(LIMIT_MS)
    expect(value.status).toBe(200)
    expect(await value.json()).toMatchObject({ snapshot: true })
    expect(connections - before).toBe(0)
  })

  it('公开读取按语言 Cookie 定语言，不改 Cookie', async () => {
    if (!templateConfig.i18n.enabled) return
    const { value } = await serverFn({
      ...(await publicReadHeaders()),
      cookie: `${await sessionCookie()}; PARAGLIDE_LOCALE=zh`,
    })
    expect(await value.text()).toBe('zh')
    expect(value.headers.get('set-cookie')).toBeNull()
  })

  it.each([
    ['有同源 Referer', { referer: 'https://app.example/zh/pricing' }],
    ['没有 Referer', {}],
  ])('其余 server function %s：按时交给处理函数', async (_name, headers) => {
    const { value, ms } = await serverFn(headers)
    expect(ms).toBeLessThan(LIMIT_MS)
    expect(value.status).toBe(200)
    expect(value.headers.get('set-cookie')).toBeNull()
  })

  it('其余 server function 没有 Referer 时截止后按语言 Cookie 继续', async () => {
    if (!templateConfig.i18n.enabled) return
    const { value } = await serverFn({ cookie: `${await sessionCookie()}; PARAGLIDE_LOCALE=zh` })
    expect(await value.text()).toBe('zh')
  })
})

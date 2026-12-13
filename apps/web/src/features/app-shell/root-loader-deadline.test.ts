import { createServer, type Server, type Socket } from 'node:net'
import { parseAuthEnv } from '@saas/auth'
import { createDb } from '@saas/db'
import type { KeyValueStore } from '@saas/platform'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { examplePricingCatalog } from '../../../scripts/pricing-snapshot.ts'

// 冷库回归（模板 0.21.2）：业务库与公开查询都接上「接受连接但不握手」的本机端口，
// 跑真实的根布局与 /pricing 路由加载（真实 server function 处理函数、数据库驱动和认证），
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
}))
vi.mock('@tanstack/react-start/server', async (original) => ({
  ...(await original<typeof import('@tanstack/react-start/server')>()),
  getRequest: () => state.request,
}))
vi.mock('../../server/runtime.ts', async (original) => ({
  ...(await original<typeof import('../../server/runtime.ts')>()),
  getWebRuntime: () => state.runtime,
}))
vi.mock('@saas/shared/log', () => ({ log: { warn: vi.fn(), error: vi.fn(), info: vi.fn() } }))
vi.stubGlobal('__PRICING_SNAPSHOT__', examplePricingCatalog())

import { Route as RootRoute } from '../../routes/__root.tsx'
import { Route as PricingRoute } from '../../routes/pricing.tsx'
import { createWebAuth } from '../../server/auth.ts'
import { OPTIONAL_READ_DEADLINE_MS } from '../../server/optional-read.ts'
import { templateConfig } from '../../server/template-config.ts'

const SECRET = 'root-loader-deadline-secret-0123456789abcdef'
const sockets = new Set<Socket>()
let server: Server
let port = 0
const hangingDb = () =>
  createDb(`postgres://app:app@127.0.0.1:${port}/db`, { connect_timeout: 30, max: 2 })

beforeAll(async () => {
  server = createServer((socket) => {
    // 接受连接，不回 Postgres 握手：与冷库或网络挂起时的表现相同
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
const loadRoot = () => (RootRoute.options.loader as () => Promise<Record<string, unknown>>)()
const loadPricing = () => (PricingRoute.options.loader as () => Promise<unknown>)()

describe('数据库挂起时公开页的根布局与定价加载按时返回', () => {
  it('匿名请求：不为模拟登录读库，公告超时按「暂未读到」返回并交给后台继续', async () => {
    state.request = new Request('https://app.example/pricing')
    const [root, pricing] = await Promise.all([timed(loadRoot), timed(loadPricing)])
    expect(root.ms).toBeLessThan(LIMIT_MS)
    expect(pricing.ms).toBeLessThan(LIMIT_MS)
    expect(root.value).toMatchObject({ impersonation: null, announcement: null })
    expect(pricing.value).toMatchObject({ plans: examplePricingCatalog().plans, snapshot: true })
    // 构建快照态的可买状态未确认：结构化数据不输出套餐报价，也就不会宣称缺货
    const head = (PricingRoute.options.head as (context: unknown) => unknown)({
      matches: [{ routeId: '__root__', loaderData: { appUrl: 'https://app.example' } }],
      loaderData: pricing.value,
    })
    expect(JSON.stringify(head)).not.toMatch(/Product|OutOfStock/)
    // 公告读取与目录刷新都在后台继续
    expect(background.length).toBeGreaterThanOrEqual(2)
  })

  it('带有效签名会话：模拟登录状态超时按「未知」返回，水合后由横幅补查', async () => {
    state.request = new Request('https://app.example/pricing', {
      headers: { cookie: await sessionCookie() },
    })
    const [root, pricing] = await Promise.all([timed(loadRoot), timed(loadPricing)])
    expect(root.ms).toBeLessThan(LIMIT_MS)
    expect(pricing.ms).toBeLessThan(LIMIT_MS)
    expect(root.value).toMatchObject({ impersonation: 'unknown', announcement: null })
  })
})

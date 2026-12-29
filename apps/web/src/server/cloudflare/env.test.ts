import { LOCAL_DEMO_HINT } from '@saas/config'
import { withLogContext } from '@saas/shared/log'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { templateConfig } from '../template-config.ts'
import { checkEnv, pluginBindingStatus } from './env.ts'

// 用例首次导入整个服务端入口，建项目验证矩阵并行构建副本、机器负载高时会超过默认 5 秒（审查与本地都复现过），
// 这里只放宽时限，不改断言
vi.setConfig({ testTimeout: 20_000 })

// Node 单元测试只校验清单声明的绑定形状，不装配 Workerd Workflow adapter。
// 入口用例（server.ts）只走到静态文件与环境校验，Start 处理器与 Sentry 包装换成替身。
vi.mock('@saas/platform/cloudflare', () => ({
  createCloudflareWorkflow: vi.fn(),
  createCloudflareRequestMetadata: () => ({ requestId: 'entry-request', clientIp: null }),
  createCloudflareBackgroundTasks: () => ({ waitUntil: vi.fn() }),
  createCloudflareKv: (binding: unknown) => binding,
  createCloudflareDatabase: (env: { HYPERDRIVE: { connectionString: string } }) => ({
    business: () => env.HYPERDRIVE.connectionString,
  }),
}))
const start = vi.hoisted(() => vi.fn())
vi.mock('@tanstack/react-start/server', async (original) => ({
  ...(await original<typeof import('@tanstack/react-start/server')>()),
  createStartHandler: () => start,
}))
vi.mock('./sentry.ts', async (original) => ({
  ...(await original<typeof import('./sentry.ts')>()),
  instrumentWeb: (handler: unknown) => handler,
}))

// 校验用例固定要求 OAuth 与 Turnstile，生成项目关闭登录方式时仍覆盖缺失变量。
vi.mock('../template-config.ts', async (original) => {
  const { templateConfig } = await original<typeof import('../template-config.ts')>()
  return {
    templateConfig: {
      ...templateConfig,
      auth: { ...templateConfig.auth, oauth: ['google', 'github'], turnstile: true },
      features: { ...templateConfig.features, publicApi: false },
    },
  }
})

const SECRET = 'postgres://app:super-secret@db.internal.example:5432/app'

/** 齐全的 env：Hyperdrive、形状正确的 Workflow / Queue / KV / 限流计数绑定，以及模板配置要求的认证变量 */
function completeEnv() {
  const fn = () => undefined
  return {
    HYPERDRIVE: { connectionString: SECRET },
    AI_MEDIA_WORKFLOW: { create: fn, get: fn },
    // 模板启用的 agents 插件声明的 Durable Object 绑定（plugins.worker.gen.ts）
    AGENT_CONVERSATION: { idFromName: fn, get: fn },
    EMAIL_QUEUE: { send: fn },
    CACHE: { get: fn, put: fn, delete: fn },
    RATE_LIMITER: { idFromName: fn, idFromString: fn, get: fn },
    APP_URL: 'http://localhost:3000',
    BETTER_AUTH_SECRET: 'x'.repeat(32),
    TURNSTILE_SECRET_KEY: 'turnstile-secret',
    TURNSTILE_SITE_KEY: 'turnstile-site-key',
    GOOGLE_CLIENT_ID: 'google-id',
    GOOGLE_CLIENT_SECRET: 'google-secret',
    GITHUB_CLIENT_ID: 'github-id',
    GITHUB_CLIENT_SECRET: 'github-secret',
  }
}

function captureErrors() {
  return vi.spyOn(console, 'error').mockImplementation(() => {})
}

describe('checkEnv（请求入口的环境校验）', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('缺少必需绑定时返回 500，日志只含变量名', async () => {
    const error = captureErrors()
    const { HYPERDRIVE: _, ...env } = completeEnv()
    const response = withLogContext({ requestId: 'env-request' }, () =>
      checkEnv({ ...env, OTHER_SECRET: SECRET }),
    )
    expect(response?.status).toBe(500)
    const body = await response?.text()
    expect(body).toBe('Internal Server Error')

    expect(error).toHaveBeenCalledTimes(1)
    const logged = error.mock.calls.flat().join(' ')
    expect(JSON.parse(logged)).toEqual({
      level: 'error',
      event: 'env.invalid',
      requestId: 'env-request',
      missing: ['HYPERDRIVE'],
      invalid: [],
      hint: LOCAL_DEMO_HINT,
    })
    expect(logged).not.toContain(SECRET)
  })

  it('绑定格式非法时返回 500，日志不含取值', () => {
    const error = captureErrors()
    const response = checkEnv({
      ...completeEnv(),
      HYPERDRIVE: { connectionString: '' },
      OTHER_SECRET: SECRET,
    })
    expect(response?.status).toBe(500)
    const logged = error.mock.calls.flat().join(' ')
    expect(JSON.parse(logged)).toEqual({
      level: 'error',
      event: 'env.invalid',
      missing: [],
      invalid: ['HYPERDRIVE'],
      hint: LOCAL_DEMO_HINT,
    })
    expect(logged).not.toContain(SECRET)
  })

  it('普通产物遇到本地演示的变量时返回 500，不当成演示', () => {
    const error = captureErrors()
    for (const SENTRY_ENVIRONMENT of ['production', 'staging', undefined])
      expect(checkEnv({ ...completeEnv(), SENTRY_ENVIRONMENT, LOCAL_DEMO: '1' })?.status).toBe(500)
    expect(JSON.parse(String(error.mock.calls[0]?.[0]))).toMatchObject({ invalid: ['LOCAL_DEMO'] })
  })

  it('Queue 绑定形状非法时返回 500 并列出绑定名', () => {
    const error = captureErrors()
    expect(checkEnv({ ...completeEnv(), EMAIL_QUEUE: {} })?.status).toBe(500)
    expect(JSON.parse(error.mock.calls.flat().join(' '))).toMatchObject({
      missing: [],
      invalid: ['EMAIL_QUEUE'],
    })
  })

  it.skipIf(!templateConfig.plugins.media)(
    '插件绑定不进入全站校验：媒体缺 Workflow 绑定时只有该插件不可用，可选 AI 绑定可以省略',
    () => {
      const error = captureErrors()
      const { AI_MEDIA_WORKFLOW: _, ...env } = completeEnv()
      expect(checkEnv(env)).toBeNull()
      expect(pluginBindingStatus(env).media).toBe('unavailable')
      expect(JSON.parse(error.mock.calls.flat().join(' '))).toEqual({
        level: 'error',
        event: 'plugin.bindings_invalid',
        plugin: 'media',
        missing: ['AI_MEDIA_WORKFLOW'],
        invalid: [],
      })
    },
  )

  it('插件绑定形状不对与缺失同样只影响该插件', () => {
    captureErrors()
    const fn = () => undefined
    const plugins = [
      { id: 'sample', bindings: [{ name: 'SAMPLE_BUCKET', kind: 'r2' as const }] },
      { id: 'optional', bindings: [{ name: 'AI', kind: 'ai' as const, optional: true }] },
      { id: 'none', bindings: [] },
    ]
    expect(pluginBindingStatus({ SAMPLE_BUCKET: {} }, plugins)).toEqual({
      sample: 'unavailable',
      optional: 'up',
    })
    expect(
      pluginBindingStatus({ SAMPLE_BUCKET: { get: fn, put: fn, delete: fn } }, plugins),
    ).toEqual({
      sample: 'up',
      optional: 'up',
    })
  })

  it('缺少 KV / 限流计数绑定与认证变量时一并列出（按模板配置要求）', () => {
    const error = captureErrors()
    const {
      CACHE: _c,
      RATE_LIMITER: _r,
      BETTER_AUTH_SECRET: _s,
      GITHUB_CLIENT_SECRET: _g,
      TURNSTILE_SITE_KEY: _k,
      ...env
    } = completeEnv()
    const response = checkEnv({ ...env, TURNSTILE_SECRET_KEY: '' })
    expect(response?.status).toBe(500)
    const logged = error.mock.calls.flat().join(' ')
    expect(JSON.parse(logged)).toEqual({
      level: 'error',
      event: 'env.invalid',
      missing: [
        'BETTER_AUTH_SECRET',
        'CACHE',
        'GITHUB_CLIENT_SECRET',
        'RATE_LIMITER',
        'TURNSTILE_SITE_KEY',
      ],
      invalid: ['TURNSTILE_SECRET_KEY'],
      hint: LOCAL_DEMO_HINT,
    })
    expect(logged).not.toContain('google-secret')
  })

  it('配置齐全时放行', () => {
    const error = captureErrors()
    const env = completeEnv()
    expect(checkEnv(env)).toBeNull()
    expect(checkEnv(env)).toBeNull()
    expect(error).not.toHaveBeenCalled()
  })

  it('非法文本出口在请求入口拒绝，日志只含字段名', () => {
    const error = captureErrors()
    expect(checkEnv({ ...completeEnv(), AI_TEXT_EGRESS: 'private-invalid' })?.status).toBe(500)
    const logged = error.mock.calls.flat().join(' ')
    expect(JSON.parse(logged).invalid).toEqual(['AI_TEXT_EGRESS'])
    expect(logged).not.toContain('private-invalid')
    expect(checkEnv({ ...completeEnv(), AI_TEXT_EGRESS: 'direct' })).toBeNull()
  })

  it('支付模式由入口工厂校验，不阻断公开页面', () => {
    expect(checkEnv({ ...completeEnv(), PAYMENT_MODE: 'invalid' })).toBeNull()
    expect(checkEnv({ ...completeEnv(), SENTRY_ENVIRONMENT: 'production' })).toBeNull()
  })

  it('故障开关只允许 staging enabled，生产 disabled 和未知环境开启均安全拒绝', () => {
    const error = captureErrors()
    for (const env of [
      { AI_FAULT_INJECTION: 'enabled', SENTRY_ENVIRONMENT: 'production' },
      { AI_FAULT_INJECTION: 'disabled', SENTRY_ENVIRONMENT: 'production' },
      { AI_FAULT_INJECTION: 'enabled' },
      { AI_FAULT_INJECTION: 'enabled', SENTRY_ENVIRONMENT: 'private-unknown' },
      { AI_FAULT_INJECTION: 'private-invalid', SENTRY_ENVIRONMENT: 'staging' },
    ])
      expect(checkEnv({ ...completeEnv(), ...env })?.status).toBe(500)
    for (const [logged] of error.mock.calls) {
      expect(JSON.parse(String(logged)).invalid).toEqual(['AI_FAULT_INJECTION'])
      expect(logged).not.toContain('private-')
    }
    for (const env of [
      { AI_FAULT_INJECTION: 'disabled' },
      { AI_FAULT_INJECTION: 'enabled', SENTRY_ENVIRONMENT: 'staging' },
    ])
      expect(checkEnv({ ...completeEnv(), ...env })).toBeNull()
  })
})

describe('主 Worker 环境校验失败', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('认证密钥缺失时页面一律 500 并记录缺失项；静态文件不受影响', async () => {
    const error = captureErrors()
    const { BETTER_AUTH_SECRET: _, ...env } = completeEnv()
    const assets = {
      fetch: vi.fn(async (request: Request) =>
        new URL(request.url).pathname === '/assets/app.js'
          ? new Response('app()')
          : new Response('Not found', { status: 404 }),
      ),
    }
    const { default: entry } = await import('../../server.ts')
    const call = (path: string) =>
      entry.fetch(
        new Request(`https://example.test${path}`) as Parameters<typeof entry.fetch>[0],
        { ...env, ASSETS: assets } as unknown as Cloudflare.Env,
        { waitUntil: () => undefined } as unknown as ExecutionContext,
      )

    // 预渲染首页由前置 Worker 返回（src/front/index.test.ts），主 Worker 不再查找它
    for (const path of ['/', '/login']) {
      const response = await call(path)
      expect(response.status, path).toBe(500)
      expect(await response.text()).toBe('Internal Server Error')
    }
    expect(assets.fetch).not.toHaveBeenCalled()
    expect(await (await call('/assets/app.js')).text()).toBe('app()')
    const missing = await call('/assets/old.js')
    expect([missing.status, missing.headers.get('cache-control')]).toEqual([404, 'no-store'])
    const logged = error.mock.calls.map((args) => JSON.parse(String(args[0])))
    expect(logged).toContainEqual(
      expect.objectContaining({ event: 'env.invalid', missing: ['BETTER_AUTH_SECRET'] }),
    )
  })

  it.skipIf(!templateConfig.billing.enabled).each(['EMAIL_QUEUE', 'HYPERDRIVE', 'CACHE'] as const)(
    '缺少 %s 时只有各语言的定价页照常渲染，不缓存、不带支付密钥，其余动态路由与接口仍 500',
    async (binding) => {
      captureErrors()
      const { [binding]: _, ...env } = { ...completeEnv(), STRIPE_SECRET_KEY: 'sk_test_hidden' }
      const { getWebRuntime } = await import('../runtime.ts')
      const { default: entry } = await import('../../server.ts')
      const seen: unknown[] = []
      start.mockImplementation(async () => {
        const runtime = getWebRuntime()
        seen.push(runtime.config)
        expect(runtime.purchaseClosed).toBe(true)
        // 缺数据库时在读目录的地方才出错，由定价页按读库失败处理
        if (binding === 'HYPERDRIVE') expect(() => runtime.db).toThrow()
        else expect(runtime.db).toBe(SECRET)
        expect(() => runtime.auth).toThrow()
        return new Response('<html>', { headers: { 'cache-control': 'public, max-age=60' } })
      })
      const call = (path: string, init?: RequestInit) =>
        entry.fetch(
          new Request(`https://example.test${path}`, init) as Parameters<typeof entry.fetch>[0],
          {
            ...env,
            ASSETS: { fetch: async () => new Response(null, { status: 404 }) },
          } as unknown as Cloudflare.Env,
          { waitUntil: () => undefined } as unknown as ExecutionContext,
        )
      const { enabled, locales, defaultLocale } = templateConfig.i18n
      const pages = (enabled ? locales : [defaultLocale]).map((locale) =>
        locale === defaultLocale ? '/pricing' : `/${locale.toLowerCase()}/pricing`,
      )
      for (const page of pages)
        for (const method of ['GET', 'HEAD']) {
          const response = await call(page, { method })
          expect([response.status, response.headers.get('cache-control')], page).toEqual([
            200,
            'no-store',
          ])
        }
      expect(seen).toHaveLength(2 * pages.length)
      expect(JSON.stringify(seen)).not.toContain('sk_test_hidden')
      for (const [path, method] of [
        ['/', 'GET'],
        ['/login', 'GET'],
        ['/app', 'GET'],
        ['/pricing', 'POST'],
        ['/pricing/other', 'GET'],
        ['/api/health', 'GET'],
        ['/_serverFn/pricing', 'GET'],
      ] as const)
        expect((await call(path, { method })).status, `${method} ${path}`).toBe(500)
      expect(seen).toHaveLength(2 * pages.length)
    },
  )
})

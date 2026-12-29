// 本地演示的请求运行时：顶替两种目标各自的装配（server.ts、node/runtime.ts），不读环境变量、绑定和密钥，也不建任何连接。
// 所有人都是未登录的访客；公开页各自取示例或空数据，漏掉的取库、限流、发信等调用马上报错，不等连接超时。
import type { BackgroundTasks, RequestMetadata } from '@saas/platform'
import { AppError, toErrorResponse } from '@saas/shared'
import { prerenderRules } from '../features/marketing/prerender.ts'
import type { FrontVersion } from './front-version.ts'
import { LOCAL_DEMO_URL } from './local-demo.ts'
import type { WebRuntime } from './runtime.ts'

export const LOCAL_DEMO_ERROR = 'LOCAL_DEMO'

/**
 * 演示的会话 Cookie 名，也是产物检查认的标记（scripts/check-demo-artifact.mjs）。不会有人带着这个 Cookie：
 * 平时在同一个 localhost 上登录留下的 Cookie 也不会被拿来查会话。
 */
const DEMO_SESSION_COOKIE = 'saas-local-demo-artifact'

function demoError(): AppError {
  return new AppError(
    LOCAL_DEMO_ERROR,
    'This is a local demo without a database. Connect a database and run `pnpm dev` to use this feature.',
    { status: 503 },
  )
}

const unavailable = (): never => {
  throw demoError()
}

/** 取任何方法都立即报错；`then` 与内部符号除外，让它能经过 await、日志与序列化 */
function unavailableFacade<T extends object>(known: Partial<T> = {}): T {
  return new Proxy(known as T, {
    get(target, key) {
      if (key in target) return target[key as keyof T]
      if (typeof key === 'symbol' || key === 'then') return undefined
      return unavailable()
    },
  })
}

export function createDemoRuntime(
  requestMeta: RequestMetadata,
  { background, front }: { background?: BackgroundTasks; front?: FrontVersion | null } = {},
): WebRuntime {
  const db = unavailableFacade<WebRuntime['db']>()
  // 会话守卫先按 Cookie 名找会话，找不到就按未登录处理，走不到取库（@saas/auth 的 requireFreshSession）
  const auth = unavailableFacade({
    $context: Promise.resolve({
      secret: DEMO_SESSION_COOKIE,
      authCookies: { sessionToken: { name: DEMO_SESSION_COOKIE } },
    }),
  }) as unknown as WebRuntime['auth']
  return {
    config: { APP_URL: LOCAL_DEMO_URL ?? '', BETTER_AUTH_SECRET: '' } as WebRuntime['config'],
    db,
    publicDb: db,
    auth,
    ...(background && { background }),
    ...(front !== undefined && { front }),
    requestMeta,
    purchaseClosed: true,
    authPageRules: prerenderRules('cloudflare'),
    cache: { get: async () => null, put: async () => {}, delete: async () => {} },
    rateLimiter: { limit: async () => unavailable() },
    emailQueue: { available: false },
    eventsQueue: { available: false },
    files: { available: false },
    ai: { available: false },
    shareCardRenderer: { available: false },
    shareCardCache: { available: false },
    createAuth: unavailable,
    handleAuthRequest: async () => {
      const { status, body } = toErrorResponse(demoError())
      return Response.json(body, { status, headers: { 'cache-control': 'no-store' } })
    },
  }
}

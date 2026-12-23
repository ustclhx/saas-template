// web Worker 的动态请求处理（入口 src/server.ts 在首个未命中静态资源的请求时按需 import()，隔离环境内只加载一次）。
// 认证、存储、计费、增长、插件前置处理、TanStack Start 处理器与 Sentry 包装都只从这里进入，
// 预渲染静态页命中时不加载、不求值这些依赖。
// 顺序：插件 fetch 前置处理（plugins.worker.gen.ts）→ 公开 API 闸 → IndexNow 密钥文件（features/seo/indexnow-key.ts）
// → /admin/** 角色守卫（features/admin/gate.ts，非 admin 与不存在的页面得到相同的 404）→ Paraglide 按 URL 前缀 / Cookie 确定语言（features/i18n/routing.ts）→ Start。
// 结束时输出一行 `http.request`（@saas/shared/log），带入口传来的分段计时。
import { type AuthEmail, parseAuthEnv, type SendAuthEmail } from '@saas/auth'
import { loadEnv } from '@saas/config'
import type { Database } from '@saas/db'
import {
  createCacheFailureMonitor,
  type KeyValueStore,
  monitorKeyValueStore,
  type RequestMetadata,
} from '@saas/platform'
import {
  createCloudflareBackgroundTasks,
  createCloudflareDatabase,
  createCloudflareKv,
  createCloudflareQueue,
  createCloudflareRateLimiter,
} from '@saas/platform/cloudflare'
import { AppError } from '@saas/shared'
import { log } from '@saas/shared/log'
import { createShareCardInvalidator, getFileDownload } from '@saas/storage'
import { createCloudflareStorage } from '@saas/storage/cloudflare'
import { createStartHandler } from '@tanstack/react-start/server'
import { APIError } from 'better-auth/api'
import { gateAdminRequest } from '../../features/admin/gate.ts'
import { handleAuthRequest } from '../../features/admin/impersonation-http.ts'
import { createSignUpRecorder } from '../../features/analytics/server.ts'
import {
  gatePublicApiRequest,
  isPublicApiPath,
  normalizePublicApiNotFound,
} from '../../features/api-keys/gate.ts'
import { createBillingDeletionSteps } from '../../features/billing/deletion.server.ts'
import { assertSignupAdmission } from '../../features/growth/service.ts'
import { gateLocaleRequest } from '../../features/i18n/gate.ts'
import { localizeRequest } from '../../features/i18n/request.server.ts'
import {
  cacheAlertSender,
  type OperationsQueueMessage,
} from '../../features/notifications/operations.ts'
import { createPluginAiWorkflow, runPluginFetch } from '../../features/plugins/extensions.ts'
import { indexNowKeyFile, requestLogPath } from '../../features/seo/indexnow-key.ts'
import workerPlugins, { setupWorkerPlugins } from '../../plugins.worker.gen.ts'
import { createWebAuth } from '../auth.ts'
import { createQueueAuthEmailSender, userLocaleByEmail } from '../auth-email.ts'
import { renderPage } from '../render.ts'
import { withRequestedPath } from '../request-path.server.ts'
import { getWebRuntime, type WebRuntime, withWebRuntime } from '../runtime.ts'
import { SENTRY_TEST_PATH, sentryTest } from '../sentry-test.ts'
import { guardServerFnPath } from '../server-fn-guard.ts'
import { templateConfig } from '../template-config.ts'
import { checkEnv, webEnvSchema } from './env.ts'
import { pluginBindingStatus } from './plugin-status.ts'
import { captureServerError, instrumentWeb, sentryEnabled } from './sentry.ts'

const startHandler = guardServerFnPath(
  createStartHandler((context) => renderPage(context, captureServerError)),
)

const worker = instrumentWeb({
  fetch(request, env, ctx) {
    const invalid = checkEnv(env)
    if (invalid) return Promise.resolve(invalid)
    if (new URL(request.url).pathname === SENTRY_TEST_PATH)
      return sentryTest(request, getWebRuntime())
    return logged(
      request,
      async () =>
        (await runPluginFetch(workerPlugins, request, env, ctx)) ??
        gatePublicApiRequest(request, templateConfig) ??
        indexNowKeyFile(request, templateConfig, env) ??
        (await withRequestedPath(request, async () =>
          localized(gateLocaleRequest(await gateAdminRequest(request, getWebRuntime()))),
        )),
    )
  },
} satisfies ExportedHandler<Cloudflare.Env>)

/** 本隔离环境的缓存失败计数（跨请求累计） */
const cacheMonitor = createCacheFailureMonitor()

/** 入口在进入动态处理前测得的分段计时，随本请求的 `http.request` 一起输出 */
export interface EntryTiming {
  /** 本隔离环境处理的第一个请求（模块级标志，新实例冷启动后的首个请求为 true） */
  readonly coldStart: boolean
  /** 项目闸门与静态资源查找（未命中）耗时 */
  readonly assetMs: number
  /** 等待本模块加载的耗时：首个动态请求含模块求值，之后为 0 */
  readonly loadMs: number
}

// Sentry 包装（instrumentWeb）只接收 (request, env, ctx)，计时按请求对象传给 logged
const entryTimings = new WeakMap<Request, EntryTiming>()

// 只记录方法与路径：查询串可能带令牌（魔法链接、重置密码等）
async function logged(request: Request, handle: () => Promise<Response>): Promise<Response> {
  const started = Date.now()
  const { method } = request
  const pathname = new URL(request.url).pathname
  // 密钥文件地址只记模板，不把密钥写进日志
  const path = requestLogPath(pathname)
  const timing = entryTimings.get(request)
  try {
    const handled = await handle()
    const response = isPublicApiPath(pathname) ? await normalizePublicApiNotFound(handled) : handled
    log.info('http.request', {
      method,
      path,
      status: response.status,
      durationMs: Date.now() - started,
      ...timing,
    })
    return response
  } catch (error) {
    log.error('http.request', {
      method,
      path,
      status: error instanceof AppError ? error.status : 500,
      durationMs: Date.now() - started,
      ...timing,
      error,
    })
    throw error
  }
}

// 交给 TanStack Start 的仍是原始地址，语言前缀由路由器的 rewrite 去掉（与 SSR 后的客户端一致）
function localized(request: Request): Promise<Response> {
  return localizeRequest(request, getWebRuntime(), () => startHandler(request))
}

/**
 * 入口导入本模块成功后调用一次（只缓存成功）：插件登记等可能失败、允许重试的副作用放在这里，不放模块顶层。
 * 与类实例的共享初始化（@saas/platform/cloudflare/worker-setup）共用 setupWorkerPlugins，已成功的步骤不重复。
 */
export function setupDynamic(): void {
  setupWorkerPlugins()
}

/** 环境校验已通过的动态请求：装配本请求的运行时，交给插件、各闸门与 TanStack Start。 */
export function handleDynamicRequest(
  request: Parameters<typeof worker.fetch>[0],
  env: Cloudflare.Env,
  ctx: ExecutionContext,
  requestMeta: RequestMetadata,
  timing: EntryTiming,
): Promise<Response> {
  entryTimings.set(request, timing)
  return withWebRuntime(createCloudflareWebRuntime(env, requestMeta, ctx), async () =>
    worker.fetch(request, env, ctx),
  )
}

/** Workers 的默认 Cache API；web 的 tsconfig 同时含 DOM 声明，`caches.default` 在此显式取用。 */
function edgeCache(): Cache {
  return (caches as unknown as { default: Cache }).default
}

/** CF bindings 仅在入口装配；getter 保证公开页降级时不提前创建认证/数据库资源。 */
function createCloudflareWebRuntime(
  env: Cloudflare.Env,
  requestMeta: RequestMetadata,
  ctx: ExecutionContext,
): WebRuntime {
  const config = {
    ...parseAuthEnv(env, templateConfig),
    TURNSTILE_SITE_KEY: env.TURNSTILE_SITE_KEY,
    PLAUSIBLE_DOMAIN: env.PLAUSIBLE_DOMAIN,
    PLAUSIBLE_HOST: env.PLAUSIBLE_HOST,
    PLAUSIBLE_SITES: env.PLAUSIBLE_SITES,
    PVUV_SITE: env.PVUV_SITE,
    PVUV_SITES: env.PVUV_SITES,
    INDEXNOW_KEY: env.INDEXNOW_KEY,
    INDEXNOW_KEYS: env.INDEXNOW_KEYS,
    PAYMENT_MODE: env.PAYMENT_MODE,
    SENTRY_ENVIRONMENT: env.SENTRY_ENVIRONMENT,
    AI_FAULT_INJECTION: env.AI_FAULT_INJECTION,
    UI_PREVIEW: env.UI_PREVIEW,
    ...(env.STRIPE_SECRET_KEY === undefined ? {} : { STRIPE_SECRET_KEY: env.STRIPE_SECRET_KEY }),
    ...(env.STRIPE_WEBHOOK_SECRET === undefined
      ? {}
      : { STRIPE_WEBHOOK_SECRET: env.STRIPE_WEBHOOK_SECRET }),
    ...(env.PAYPAL_CLIENT_ID === undefined ? {} : { PAYPAL_CLIENT_ID: env.PAYPAL_CLIENT_ID }),
    ...(env.PAYPAL_CLIENT_SECRET === undefined
      ? {}
      : { PAYPAL_CLIENT_SECRET: env.PAYPAL_CLIENT_SECRET }),
    ...(env.PAYPAL_WEBHOOK_ID === undefined ? {} : { PAYPAL_WEBHOOK_ID: env.PAYPAL_WEBHOOK_ID }),
  }
  const databases = createCloudflareDatabase(env)
  const files = createCloudflareStorage(env)
  // 缓存读写连续失败时发运营通知（每类每天一条，不带键名）；计数跨请求在本隔离环境里累计
  const alertQueue = env.EVENTS_QUEUE && createCloudflareQueue(env.EVENTS_QUEUE)
  const cache = monitorKeyValueStore(
    createCloudflareKv(env.CACHE),
    cacheMonitor,
    cacheAlertSender(
      alertQueue && {
        send: (message, options) => alertQueue.send(message as OperationsQueueMessage, options),
      },
    ),
    (pending) => ctx.waitUntil(pending),
  )
  const rateLimiter = createCloudflareRateLimiter(env)
  const queue = createCloudflareQueue(env.EMAIL_QUEUE)
  const workersAi = env.AI
  const createAuth = (db: Database, authCache: KeyValueStore = cache) => {
    const queued = createQueueAuthEmailSender({
      queue,
      appName: templateConfig.app.name,
      appUrl: config.APP_URL,
      resolveLocale: userLocaleByEmail(db),
    })
    // 本地调试行为与旧接线一致；生产队列消息不写入日志。
    const sendEmail: SendAuthEmail = import.meta.env.DEV
      ? async (email: AuthEmail) => {
          console.log('[dev] auth email', email)
          await queued(email)
        }
      : queued
    return createWebAuth(config, db, {
      cache: authCache,
      rateLimiter,
      clientIp: requestMeta.clientIp,
      sendEmail,
      ...(files.shareCards && {
        cleanupShareCards: createShareCardInvalidator(files.shareCards, cache)
          .cleanupWorkspaceShareCards,
      }),
      deletionSteps: createBillingDeletionSteps(config, db, cache),
      onUserSignedUp: createSignUpRecorder({
        db,
        queue: env.EVENTS_QUEUE && createCloudflareQueue(env.EVENTS_QUEUE),
        clientIp: requestMeta.clientIp,
      }),
      beforeUserCreate: async (user, headers) => {
        try {
          await assertSignupAdmission(
            {
              db,
              config: templateConfig,
              secret: config.BETTER_AUTH_SECRET,
            },
            user.email,
            headers,
          )
        } catch (error) {
          if (error instanceof AppError)
            throw APIError.from('FORBIDDEN', { code: error.code, message: error.message })
          throw error
        }
      },
    })
  }
  let auth: ReturnType<typeof createAuth> | undefined
  const textConfig = loadEnv(env, webEnvSchema)
  const background = createCloudflareBackgroundTasks(ctx)
  const runtime: WebRuntime = {
    background,
    config,
    cache,
    rateLimiter,
    requestMeta,
    observability: { enabled: sentryEnabled(env), captureError: captureServerError },
    files: { available: true, value: files },
    // 渲染器只在分享卡片路由首次调用时加载；首页与其他路由的闭包不含 satori / resvg / 字体
    shareCardRenderer: env.ASSETS
      ? {
          available: true,
          value: () =>
            import('./share-card-renderer.ts').then((module) =>
              module.workersShareCardRenderer(env.ASSETS),
            ),
        }
      : { available: false },
    pluginStatus: pluginBindingStatus(env),
    ...(env.CF_VERSION_METADATA?.id && { workerVersionId: env.CF_VERSION_METADATA.id }),
    // 分享卡片的数据中心级缓存；写入放进 waitUntil，不阻塞本次响应。
    shareCardCache: {
      available: true,
      value: {
        match: (url) => edgeCache().match(url),
        put: async (url, response) => {
          ctx.waitUntil(edgeCache().put(url, response))
        },
      },
    },
    emailQueue: { available: true, value: queue },
    eventsQueue: env.EVENTS_QUEUE
      ? { available: true, value: createCloudflareQueue(env.EVENTS_QUEUE) }
      : { available: false },
    ai: {
      available: true,
      value: {
        config: {
          AI_FAULT_INJECTION: env.AI_FAULT_INJECTION,
          SENTRY_ENVIRONMENT: env.SENTRY_ENVIRONMENT,
          AI_TEXT_EGRESS: textConfig.AI_TEXT_EGRESS ?? 'gateway',
          OPENAI_BASE_URL: textConfig.OPENAI_BASE_URL,
          AI_GATEWAY_ACCOUNT_ID: env.AI_GATEWAY_ACCOUNT_ID,
          AI_GATEWAY_ID: env.AI_GATEWAY_ID,
          AI_GATEWAY_TOKEN: env.AI_GATEWAY_TOKEN,
          OPENAI_API_KEY: env.OPENAI_API_KEY,
          ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY,
          GOOGLE_API_KEY: env.GOOGLE_API_KEY,
          DEEPSEEK_API_KEY: env.DEEPSEEK_API_KEY,
          OPENROUTER_API_KEY: env.OPENROUTER_API_KEY,
          ...(env.FAL_KEY === undefined ? {} : { FAL_KEY: env.FAL_KEY }),
          ...(env.MEDIA_WEBHOOK_SECRET === undefined
            ? {}
            : { MEDIA_WEBHOOK_SECRET: env.MEDIA_WEBHOOK_SECRET }),
          ...(env.KIE_API_KEY === undefined ? {} : { KIE_API_KEY: env.KIE_API_KEY }),
          ...(env.KIE_WEBHOOK_SECRET === undefined
            ? {}
            : { KIE_WEBHOOK_SECRET: env.KIE_WEBHOOK_SECRET }),
          ...(env.REPLICATE_API_TOKEN === undefined
            ? {}
            : { REPLICATE_API_TOKEN: env.REPLICATE_API_TOKEN }),
          ...(env.REPLICATE_WEBHOOK_SECRET === undefined
            ? {}
            : { REPLICATE_WEBHOOK_SECRET: env.REPLICATE_WEBHOOK_SECRET }),
        },
        workersAi: workersAi
          ? { available: true, value: { run: (model, params) => workersAi.run(model, params) } }
          : { available: false },
        background,
        workflow: createPluginAiWorkflow(workerPlugins, env),
        downloadFile: {
          available: true,
          value: (input) => getFileDownload(databases.business(), files, input),
        },
      },
    },
    get db() {
      return databases.business()
    },
    get publicDb() {
      return databases.public()
    },
    get auth() {
      auth ??= createAuth(databases.business())
      return auth
    },
    createAuth,
    handleAuthRequest: (request) => handleAuthRequest(request, runtime),
  }
  return runtime
}

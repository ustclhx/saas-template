// Worker 入口（wrangler.jsonc 的 main）。
// 只处理前置 Worker（src/front/index.ts）转来的请求：预渲染页与项目闸门都在前置，这里不再查找预渲染页。
// 静态文件（server/static-files.ts）前置没有时才到这里再查一次，两边都没有就回不缓存的 404。
// 请求在交给 TanStack Start 处理之前校验环境变量与核心绑定，缺失或非法时返回 500；
// 公开的定价页除外，只用取目录所需的部分照常渲染（server/cloudflare/pricing-runtime.ts）。
// 启用插件声明的绑定按插件单独校验，缺失只让该插件入口返回 503（env.ts）。
// IndexNow 密钥文件（features/seo/indexnow-key.ts）在公开 API 闸之后、Start 之前返回。
// /admin/** 的请求先经角色守卫，非 admin 与不存在的页面得到相同的 404（features/admin/gate.ts）。
// 之后由 Paraglide 按 URL 前缀 / Cookie 确定本次请求的语言（features/i18n/routing.ts）。
// 每个请求先建立日志上下文（前置给的请求 ID，没有经过前置时新生成 UUIDv7；附 Cloudflare 的 cf-ray 便于对照平台日志），
// 结束时输出一行 `http.request`（@saas/shared/log）。
// 启用插件（plugins.worker.gen.ts）的 fetch 前置处理在网关与 Start 之前依次调用，返回 Response 即结束；
// 插件入口的具名导出（Durable Object 类等）由本入口原样导出，wrangler 绑定按类名引用。
import { type AuthEmail, parseAuthEnv, type SendAuthEmail } from '@saas/auth'
import { loadEnv, plausibleSite, pvuvSite } from '@saas/config'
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
  createCloudflareRequestMetadata,
} from '@saas/platform/cloudflare'
import { AppError, isPublicAppError, isUuidV7, toErrorResponse } from '@saas/shared'
import { log, redactConsoleErrors, withLogContext } from '@saas/shared/log'
import { createShareCardInvalidator, getFileDownload } from '@saas/storage'
import { createCloudflareStorage } from '@saas/storage/cloudflare'
import { createStartHandler } from '@tanstack/react-start/server'
import { APIError } from 'better-auth/api'
import { gateAdminRequest } from './features/admin/gate.ts'
import { handleAuthRequest } from './features/admin/impersonation-http.ts'
import { createSignUpRecorder } from './features/analytics/server.ts'
import {
  gatePublicApiRequest,
  isPublicApiPath,
  normalizePublicApiNotFound,
} from './features/api-keys/gate.ts'
import { invitationPath } from './features/auth/invitation-path.ts'
import { createBillingDeletionSteps } from './features/billing/deletion.server.ts'
import { assertSignupAdmission } from './features/growth/service.ts'
import { gateLocaleRequest } from './features/i18n/gate.ts'
import { localizeRequest } from './features/i18n/request.server.ts'
import { prerenderRules } from './features/marketing/prerender.ts'
import {
  cacheAlertSender,
  type OperationsQueueMessage,
} from './features/notifications/operations.ts'
import { createPluginAiWorkflow, runPluginFetch } from './features/plugins/extensions.ts'
import { indexNowKeyFile, requestLogPath } from './features/seo/indexnow-key.ts'
import { isPrivateRoute, localizedPrivatePaths } from './features/seo/private-paths.ts'
import workerPlugins from './plugins.worker.gen.ts'
import { withSecurityNonce } from './security-context.server.ts'
import { withSecurityHeaders, withStaticSecurityHeaders } from './security-headers.ts'
import { createWebAuth } from './server/auth.ts'
import { createQueueAuthEmailSender, userLocaleByEmail } from './server/auth-email.ts'
import { staticFileResponse } from './server/cloudflare/assets.ts'
import { checkEnv, pluginBindingStatus, webEnvSchema } from './server/cloudflare/env.ts'
import { createPricingRuntime, isPricingPage } from './server/cloudflare/pricing-runtime.ts'
import { captureServerError, instrumentWeb, sentryEnabled } from './server/cloudflare/sentry.ts'
import { createDemoRuntime } from './server/demo-runtime.ts'
import {
  FRONT_VERSION_HEADER,
  type FrontVersion,
  parseFrontVersion,
} from './server/front-version.ts'
import { LOCAL_DEMO } from './server/local-demo.ts'
import { renderPage } from './server/render.ts'
import { withRequestedPath } from './server/request-path.server.ts'
import { getWebRuntime, type WebRuntime, withWebRuntime } from './server/runtime.ts'
import { SENTRY_TEST_PATH, sentryTest } from './server/sentry-test.ts'
import { guardServerFnPath } from './server/server-fn-guard.ts'
import { templateConfig } from './server/template-config.ts'

export * from './plugins.worker.gen.ts'

// 框架与第三方库直接写到控制台的异常也按结构化日志的规则脱敏
redactConsoleErrors()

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
        // 演示没有插件要的绑定，它们的接口按不存在处理；插件页面是普通路由，不受影响
        (LOCAL_DEMO ? undefined : await runPluginFetch(workerPlugins, request, env, ctx)) ??
        gatePublicApiRequest(request, templateConfig) ??
        indexNowKeyFile(request, templateConfig, env) ??
        (await withRequestedPath(request, async () =>
          localized(gateLocaleRequest(await gateAdminRequest(request, getWebRuntime()))),
        )),
    )
  },
} satisfies ExportedHandler<Cloudflare.Env>)

const PRIVATE_ROUTES = localizedPrivatePaths(templateConfig.i18n)

/** 本隔离环境的缓存失败计数（跨请求累计） */
const cacheMonitor = createCacheFailureMonitor()

export default {
  fetch(request, workerEnv, ctx) {
    const env = LOCAL_DEMO ? demoEnv(workerEnv) : workerEnv
    // 前置总会覆盖访客传来的这两个头。没有前置版本头说明请求没有经过前置（本地开发、构建期预渲染、尚未切换的环境）：
    // 此时不信任入站的 x-request-id（可被伪造，且会混入他人的检索结果），用自己生成的编号，健康接口的 front 为 null。
    const front = parseFrontVersion(request.headers.get(FRONT_VERSION_HEADER))
    const frontRequestId = front && request.headers.get('x-request-id')
    const requestMeta = {
      ...createCloudflareRequestMetadata(request),
      ...(frontRequestId && isUuidV7(frontRequestId) && { requestId: frontRequestId }),
    }
    const context = { requestId: requestMeta.requestId, cfRay: requestMeta.cfRay }
    const nonce = crypto.randomUUID()
    const { protocol, pathname } = new URL(request.url)
    const security = {
      https: protocol === 'https:',
      noindex: isPrivateRoute(pathname, PRIVATE_ROUTES),
      nonce,
      r2AccountId: env.R2_ACCOUNT_ID,
      analyticsOrigin: plausibleSite(templateConfig.features.analytics, env)?.origin,
      clarity: Boolean(templateConfig.analytics.clarityProjectId.trim()),
      pvuv: pvuvSite(templateConfig.features.analytics, env) !== null,
    }
    return withSecurityNonce(nonce, () =>
      withLogContext(context, async () => {
        try {
          const invalid = checkEnv(env)
          // 静态文件不使用运行时绑定，先于环境校验结果返回：配置有误时已打开的页面仍能取到脚本
          const asset = await staticFileResponse(request, env.ASSETS)
          if (asset) {
            const response = await withStaticSecurityHeaders(asset, security)
            response.headers.set('x-request-id', context.requestId)
            return response
          }
          const response =
            (invalid && !LOCAL_DEMO && isPricingPage(request)
              ? await withWebRuntime(
                  createPricingRuntime(env, request, requestMeta, ctx, front),
                  () => degradedPricing(request),
                )
              : invalid) ??
            (await withWebRuntime(
              LOCAL_DEMO
                ? createDemoRuntime(requestMeta, {
                    background: createCloudflareBackgroundTasks(ctx),
                    front,
                  })
                : createCloudflareWebRuntime(env, requestMeta, ctx, front),
              () => worker.fetch(request, env, ctx),
            ))
          // WebSocket 升级（插件前置处理，如 Durable Object 连接）不能重新构造，原样返回
          if (response.status === 101) return response
          // 重定向与静态响应的 headers 可能只读，复制后再附请求 ID。
          const headers = withSecurityHeaders(response.headers, security)
          headers.set('x-request-id', context.requestId)
          return new Response(response.body, {
            status: response.status,
            statusText: response.statusText,
            headers,
          })
        } catch (error) {
          // 包装器已经捕获异常；返回无敏感细节的响应与请求 ID，便于管理员验收定位。
          log.error('http.unhandled', { error })
          if (error instanceof AppError) {
            const { status, body } = toErrorResponse(error)
            return Response.json(body, {
              status,
              headers: withSecurityHeaders({ 'x-request-id': context.requestId }, security),
            })
          }
          return new Response('Internal Server Error', {
            status: 500,
            headers: withSecurityHeaders({ 'x-request-id': context.requestId }, security),
          })
        }
      }),
    )
  },
} satisfies ExportedHandler<Cloudflare.Env>

/** 演示只留静态文件与启动校验要看的两项（demo-guard.ts），其余绑定与变量都不往下传 */
function demoEnv(env: Cloudflare.Env & { LOCAL_DEMO?: string }): Cloudflare.Env {
  const { ASSETS, SENTRY_ENVIRONMENT, LOCAL_DEMO } = env
  return { ASSETS, SENTRY_ENVIRONMENT, LOCAL_DEMO } as Partial<typeof env> as Cloudflare.Env
}

// 只记录方法与路径：查询串可能带令牌（魔法链接、重置密码等）
async function logged(request: Request, handle: () => Promise<Response>): Promise<Response> {
  const started = Date.now()
  const { method } = request
  const pathname = new URL(request.url).pathname
  // 密钥文件地址只记模板，不把密钥写进日志
  const path = requestLogPath(pathname)
  try {
    const handled = await handle()
    const response = isPublicApiPath(pathname) ? await normalizePublicApiNotFound(handled) : handled
    log.info('http.request', {
      method,
      path,
      status: response.status,
      durationMs: Date.now() - started,
    })
    return response
  } catch (error) {
    log.error('http.request', {
      method,
      path,
      status: error instanceof AppError ? error.status : 500,
      durationMs: Date.now() - started,
      error,
    })
    throw error
  }
}

// 交给 TanStack Start 的仍是原始地址，语言前缀由路由器的 rewrite 去掉（与 SSR 后的客户端一致）
function localized(request: Request): Promise<Response> {
  return localizeRequest(request, getWebRuntime(), () => startHandler(request))
}

/** 环境校验失败时的定价页：不经过插件、后台与公开接口的前置处理；配置修好前的响应一律不缓存 */
async function degradedPricing(request: Request): Promise<Response> {
  const response = await logged(request, () =>
    withRequestedPath(request, async () => localized(gateLocaleRequest(request))),
  )
  const headers = new Headers(response.headers)
  headers.set('cache-control', 'no-store')
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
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
  front: FrontVersion | null,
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
  const adminMcpLimit = templateConfig.plugins['admin-mcp']?.rateLimitPerMinute
  const rateLimiter = createCloudflareRateLimiter(env.RATE_LIMITER, {
    ...(typeof adminMcpLimit === 'number' && {
      policies: { 'admin-mcp': { limit: adminMcpLimit, periodSeconds: 60 } },
    }),
  })
  const queue = createCloudflareQueue(env.EMAIL_QUEUE)
  const workersAi = env.AI
  const background = createCloudflareBackgroundTasks(ctx)
  const createAuth = (db: Database, authCache: KeyValueStore = cache) => {
    const queued = createQueueAuthEmailSender({
      queue,
      appName: templateConfig.app.name,
      appUrl: config.APP_URL,
      resolveLocale: userLocaleByEmail(db),
      invitationPath,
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
      background,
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
          if (isPublicAppError(error))
            throw APIError.from('FORBIDDEN', { code: error.code, message: error.message })
          throw error
        }
      },
    })
  }
  let auth: ReturnType<typeof createAuth> | undefined
  const textConfig = loadEnv(env, webEnvSchema)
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
            import('./server/cloudflare/share-card-renderer.ts').then((module) =>
              module.workersShareCardRenderer(env.ASSETS),
            ),
        }
      : { available: false },
    pluginStatus: pluginBindingStatus(env),
    authPageRules: prerenderRules('cloudflare'),
    ...(env.CF_VERSION_METADATA?.id && { workerVersionId: env.CF_VERSION_METADATA.id }),
    front,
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

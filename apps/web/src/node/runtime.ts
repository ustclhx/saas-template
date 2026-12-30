import { parseAuthEnv } from '@saas/auth'
import { loadEnv } from '@saas/config'
import { loadNodeEnv, type NodeEnv, nodeStorageConfig } from '@saas/config/node'
import { createDb, type Database } from '@saas/db'
import type { EmailQueueMessage } from '@saas/email/queue'
import {
  createCacheFailureMonitor,
  type KeyValueStore,
  monitorKeyValueStore,
  type RequestMetadata,
  type TaskHealth,
} from '@saas/platform'
import {
  createNodeBackgroundTasks,
  createNodeCache,
  createNodeQueueProducer,
  createNodeRequestMetadata,
} from '@saas/platform/node'
import { AppError, isPublicAppError } from '@saas/shared'
import { log } from '@saas/shared/log'
import { createShareCardInvalidator, getFileDownload } from '@saas/storage'
import { createNodeStorage } from '@saas/storage/node'
import { APIError } from 'better-auth/api'
import { z } from 'zod'
import { handleAuthRequest } from '../features/admin/impersonation-http.ts'
import { createSignUpRecorder } from '../features/analytics/server.ts'
import { invitationPath } from '../features/auth/invitation-path.ts'
import { createBillingDeletionSteps } from '../features/billing/deletion.server.ts'
import { assertSignupAdmission } from '../features/growth/service.ts'
import { cacheAlertSender } from '../features/notifications/operations.ts'
import { createPluginAiWorkflow } from '../features/plugins/extensions.ts'
import nodePlugins from '../plugins.node-server.gen.ts'
import { createWebAuth } from '../server/auth.ts'
import { createQueueAuthEmailSender, userLocaleByEmail } from '../server/auth-email.ts'
import { createDemoRuntime } from '../server/demo-runtime.ts'
import { LOCAL_DEMO } from '../server/local-demo.ts'
import type { WebRuntime } from '../server/runtime.ts'
import { templateConfig } from '../server/template-config.ts'
import type { NodeWebObserver } from './observer-context.ts'

function unavailable(): never {
  throw new AppError('CAPABILITY_UNAVAILABLE', 'Capability is unavailable', { status: 503 })
}

/** 只供构建进程导入的 preview 使用：公开页 getter 失败走已有降级，不建立连接或读取密钥。 */
export function prerenderRuntime(requestMeta: RequestMetadata): WebRuntime {
  if (LOCAL_DEMO) return createDemoRuntime(requestMeta)
  return {
    config: {
      APP_URL: templateConfig.app.url,
      PLAUSIBLE_DOMAIN: templateConfig.analytics.plausibleDomain,
      PLAUSIBLE_HOST: templateConfig.analytics.plausibleHost,
      PLAUSIBLE_SITES: templateConfig.analytics.plausibleSites,
      PVUV_SITE: templateConfig.analytics.pvuvSite,
      PVUV_SITES: templateConfig.analytics.pvuvSites,
      BETTER_AUTH_SECRET: '',
      GOOGLE_CLIENT_ID: undefined,
      GOOGLE_CLIENT_SECRET: undefined,
      GITHUB_CLIENT_ID: undefined,
      GITHUB_CLIENT_SECRET: undefined,
      TURNSTILE_SECRET_KEY: undefined,
    },
    requestMeta,
    cache: { get: unavailable, put: unavailable, delete: unavailable },
    rateLimiter: { limit: unavailable },
    emailQueue: { available: false },
    eventsQueue: { available: false },
    files: { available: false },
    shareCardRenderer: { available: false },
    shareCardCache: { available: false },
    ai: { available: false },
    get db() {
      return unavailable()
    },
    get publicDb() {
      return unavailable()
    },
    get auth() {
      return unavailable()
    },
    createAuth: unavailable,
    handleAuthRequest: unavailable,
  }
}

/** 本地演示的进程资源：不读环境变量，不连数据库、缓存与 jobs */
export function createDemoWebProcess() {
  const background = createNodeBackgroundTasks()
  return {
    env: { SHUTDOWN_TIMEOUT_MS: 5_000 },
    background,
    metadata: createNodeRequestMetadata([]),
    requestRuntime: (requestMeta: RequestMetadata) =>
      createDemoRuntime(requestMeta, { background }),
    close: async () => {},
  }
}

/** 生产入口在 listen 前装配一次；请求引用进程 facade 并创建认证上下文。 */
export async function createNodeWebProcess(
  env: NodeEnv = loadNodeEnv({ templateConfig }),
  observer: Pick<NodeWebObserver, 'enabled' | 'captureError'> = {
    enabled: false,
    captureError: () => log.error('http.server_error'),
  },
) {
  const storageConfig = nodeStorageConfig(env)
  const storage = storageConfig ? createNodeStorage(storageConfig) : undefined
  const jobsConfig = loadEnv(
    process.env,
    z.object({
      JOBS_URL: z.url({ protocol: /^https?$/, hostname: /.+/ }).default('http://jobs:3001'),
    }),
  )
  const metadata = createNodeRequestMetadata(env.TRUSTED_PROXY_CIDRS.split(',').filter(Boolean))
  const db = createDb(env.DATABASE_URL, { max: env.DB_POOL_MAX })
  let cache: Awaited<ReturnType<typeof createNodeCache>>
  try {
    const adminMcpLimit = templateConfig.plugins['admin-mcp']?.rateLimitPerMinute
    cache = await createNodeCache({
      url: env.VALKEY_URL,
      namespace: env.CACHE_NAMESPACE,
      ...(typeof adminMcpLimit === 'number' && {
        policies: { 'admin-mcp': { limit: adminMcpLimit, periodSeconds: 60 } },
      }),
    })
  } catch (error) {
    await db.close()
    throw error
  }
  const background = createNodeBackgroundTasks()
  const emailQueue = createNodeQueueProducer<EmailQueueMessage>(db, 'email').producer
  const eventsQueue = createNodeQueueProducer<unknown>(db, 'events').producer
  const jobsHealthSchema = z.object({
    queue: z.object({ status: z.enum(['up', 'down', 'unavailable']) }),
    scheduler: z.object({
      status: z.enum(['up', 'down', 'unavailable']),
      lastCronAt: z.iso.datetime().nullable(),
    }),
  })
  // 每次readiness只读一次jobs真实探测；web不启动DBOS或伪造consumer状态。
  let probing: Promise<z.output<typeof jobsHealthSchema>> | undefined
  const readJobsHealth = () => {
    probing ??= fetch(new URL('/internal/ready', jobsConfig.JOBS_URL), {
      signal: AbortSignal.timeout(5_000),
      cache: 'no-store',
    })
      .then(async (response) => {
        if (response.status !== 200 && response.status !== 503) throw new Error('Jobs probe failed')
        return jobsHealthSchema.parse(await response.json())
      })
      .finally(() => {
        probing = undefined
      })
    return probing
  }
  const taskHealth: TaskHealth = {
    queue: async () => {
      try {
        return (await readJobsHealth()).queue
      } catch {
        return { status: 'down' }
      }
    },
    scheduler: async () => {
      try {
        return (await readJobsHealth()).scheduler
      } catch {
        return { status: 'down', lastCronAt: null }
      }
    },
  }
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
  // 缓存（Valkey）读写连续失败时发运营通知（每类每天一条，不带键名）；计数跨请求在本进程里累计
  const cacheMonitor = createCacheFailureMonitor()
  const monitored = (kv: KeyValueStore) =>
    monitorKeyValueStore(
      kv,
      cacheMonitor,
      cacheAlertSender({ send: (message, options) => eventsQueue.send(message, options) }),
    )
  const requestRuntime = (requestMeta: RequestMetadata): WebRuntime => {
    const authCache = monitored(cache.kv('auth'))
    const createAuth = (database: Database, secondaryCache: KeyValueStore = authCache) =>
      createWebAuth(config, database, {
        cache: secondaryCache,
        rateLimiter: cache.rateLimiter,
        background,
        clientIp: requestMeta.clientIp,
        sendEmail: createQueueAuthEmailSender({
          queue: emailQueue,
          appName: templateConfig.app.name,
          appUrl: config.APP_URL,
          resolveLocale: userLocaleByEmail(database),
          invitationPath,
        }),
        ...(storage?.shareCards && {
          cleanupShareCards: createShareCardInvalidator(
            storage.shareCards,
            monitored(cache.kv('settings')),
          ).cleanupWorkspaceShareCards,
        }),
        deletionSteps: createBillingDeletionSteps(config, database, authCache),
        onUserSignedUp: createSignUpRecorder({
          db: database,
          queue: eventsQueue,
          clientIp: requestMeta.clientIp,
        }),
        beforeUserCreate: async (user, headers) => {
          try {
            await assertSignupAdmission(
              { db: database, config: templateConfig, secret: config.BETTER_AUTH_SECRET },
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
    let auth: ReturnType<typeof createAuth> | undefined
    const runtime: WebRuntime = {
      config,
      db,
      publicDb: db,
      background,
      cache: monitored(cache.kv('settings')),
      rateLimiter: cache.rateLimiter,
      requestMeta,
      observability: observer,
      emailQueue: { available: true, value: emailQueue },
      eventsQueue: { available: true, value: eventsQueue },
      health: { cache: () => cache.ping(), tasks: taskHealth },
      files: storage ? { available: true, value: storage } : { available: false },
      shareCardRenderer: {
        available: true,
        value: () =>
          import('./share-card-renderer.ts').then((module) =>
            module.createNodeShareCardRenderer(module.nodeShareCardFontDir()),
          ),
      },
      // 自托管没有 Cache API：卡片由对象存储与 HTTP 缓存头承担，前置 CDN 按响应头缓存。
      shareCardCache: { available: false },
      ai: {
        available: true,
        value: {
          config: {
            AI_FAULT_INJECTION: env.AI_FAULT_INJECTION,
            SENTRY_ENVIRONMENT: env.SENTRY_ENVIRONMENT,
            AI_TEXT_EGRESS: env.AI_TEXT_EGRESS,
            OPENAI_BASE_URL: env.OPENAI_BASE_URL,
            OPENAI_API_KEY: env.OPENAI_API_KEY,
            ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY,
            GOOGLE_API_KEY: env.GOOGLE_API_KEY,
            DEEPSEEK_API_KEY: env.DEEPSEEK_API_KEY,
            OPENROUTER_API_KEY: env.OPENROUTER_API_KEY,
            AI_GATEWAY_ACCOUNT_ID: env.AI_GATEWAY_ACCOUNT_ID,
            AI_GATEWAY_ID: env.AI_GATEWAY_ID,
            AI_GATEWAY_TOKEN: env.AI_GATEWAY_TOKEN,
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
          workersAi: { available: false },
          background,
          workflow: createPluginAiWorkflow(nodePlugins, {
            env,
            storage,
            jobsUrl: jobsConfig.JOBS_URL,
          }),
          downloadFile: storage
            ? { available: true, value: (input) => getFileDownload(db, storage, input) }
            : { available: false },
        },
      },
      get auth() {
        auth ??= createAuth(db)
        return auth
      },
      createAuth,
      handleAuthRequest: (request) => handleAuthRequest(request, runtime),
    }
    return runtime
  }
  return {
    env,
    background,
    metadata,
    requestRuntime,
    close: async () => {
      await Promise.all([cache.close(), db.close()])
    },
  }
}

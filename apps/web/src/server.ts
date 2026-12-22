// Worker 入口（wrangler.jsonc 的 main）。
// 每个请求先经项目闸门（server/project-gate.ts，项目自有），再查预渲染静态资源，命中直接返回；
// 其余请求在交给动态处理之前校验环境变量与核心绑定，缺失或非法时返回 500。
// 本文件顶层只放静态路径用得到的依赖：请求元数据、日志上下文、安全 nonce、环境校验、项目闸门、静态资源与安全头。
// 认证、存储、计费、插件前置处理、TanStack Start 与 Sentry 包装在 server/cloudflare/dynamic.ts，
// 首个动态请求时按需 import() 并在隔离环境内缓存，新实例冷启动时静态请求不为它们付求值成本。
// 每个请求先建立日志上下文（新生成的 UUIDv7 请求 ID，附 Cloudflare 的 cf-ray 便于对照平台日志）；
// 静态命中输出一行 `http.static`，动态请求由 dynamic.ts 输出 `http.request`（@saas/shared/log），都带分段计时。
// 插件的类导出（Durable Object 类等，清单 entries.workerExports）经 plugins.worker-exports.gen.ts 由本入口原样导出，
// wrangler 绑定按类名引用。
import { plausibleSite, pvuvSite } from '@saas/config'
import { createCloudflareRequestMetadata } from '@saas/platform/cloudflare/request-metadata'
import { AppError, toErrorResponse } from '@saas/shared'
import { log, withLogContext } from '@saas/shared/log'
import { withSecurityNonce } from './security-context.server.ts'
import { withSecurityHeaders, withStaticSecurityHeaders } from './security-headers.ts'
import { responseBeforeRuntime } from './server/cloudflare/assets.ts'
import { checkEnv } from './server/cloudflare/env.ts'
import { templateConfig } from './server/template-config.ts'

export * from './plugins.worker-exports.gen.ts'

type DynamicModule = typeof import('./server/cloudflare/dynamic.ts')

/** 动态处理模块装载失败（模块求值或共享初始化）：不论原错误是什么都返回 500，与请求处理阶段的业务错误区分 */
class DynamicLoadError extends Error {
  constructor(cause: unknown) {
    super('Dynamic handler failed to load', { cause })
  }
}

/**
 * 动态处理模块：导入成功后调用一次 setupDynamic（插件登记），只缓存成功结果与进行中的装载。
 * setupDynamic 抛错时下一个动态请求重试；模块求值本身抛错会被运行时记住，同一隔离环境内重试仍失败，
 * 要等新实例或修复后重新发布，所以 dynamic.ts 的导入链不在模块顶层做会抛错的登记（插件写在 WorkerPluginModule.setup）。
 */
let dynamicModule: Promise<DynamicModule> | undefined

function loadDynamic(): Promise<DynamicModule> {
  dynamicModule ??= import('./server/cloudflare/dynamic.ts')
    .then((dynamic) => {
      dynamic.setupDynamic()
      return dynamic
    })
    .catch((error: unknown) => {
      dynamicModule = undefined
      throw new DynamicLoadError(error)
    })
  return dynamicModule
}

/** 本隔离环境是否已处理过请求：区分新实例的首个请求（冷启动）与后续请求 */
let warm = false

export default {
  fetch(request, env, ctx) {
    const coldStart = !warm
    warm = true
    // 不信任入站的 x-request-id：可被客户端伪造，且会混入他人的检索结果
    const requestMeta = createCloudflareRequestMetadata(request)
    const context = { requestId: requestMeta.requestId, cfRay: requestMeta.cfRay }
    const nonce = crypto.randomUUID()
    const url = new URL(request.url)
    const security = {
      https: url.protocol === 'https:',
      nonce,
      r2AccountId: env.R2_ACCOUNT_ID,
      sentryDsn: env.SENTRY_DSN,
      analyticsOrigin: plausibleSite(templateConfig.features.analytics, env)?.origin,
      clarity: Boolean(templateConfig.analytics.clarityProjectId.trim()),
      pvuv: pvuvSite(templateConfig.features.analytics, env) !== null,
    }
    return withSecurityNonce(nonce, () =>
      withLogContext(context, async () => {
        try {
          const invalid = checkEnv(env)
          // 公开页面优先（public-site-availability）：项目闸门与命中的预渲染静态资源先于环境校验结果返回，
          // 静态 HTML 不使用运行时绑定；只有动态请求因校验失败返回 500。项目可用 staticFirst 关闭。
          // Workers 里 Date.now() 只在 I/O 后前进，下面的分段计时反映等待（取资源、加载模块），不含纯 CPU 时间。
          const assetStarted = Date.now()
          const before = await responseBeforeRuntime(request, { env, envValid: !invalid })
          const assetMs = Date.now() - assetStarted
          if (before) {
            const headersStarted = Date.now()
            const response = await withStaticSecurityHeaders(before.response, security)
            response.headers.set('x-request-id', context.requestId)
            // 不记原始地址（分享令牌等可能在路径里）：静态资源记实际查到的公开资源路径，项目闸门的响应不记路径
            log.info('http.static', {
              method: request.method,
              source: before.source,
              ...(before.source === 'asset' ? { path: before.path } : {}),
              status: response.status,
              coldStart,
              assetMs,
              headersMs: Date.now() - headersStarted,
            })
            return response
          }
          let response: Response
          if (invalid) response = invalid
          else {
            const loadStarted = Date.now()
            const dynamic = await loadDynamic()
            response = await dynamic.handleDynamicRequest(request, env, ctx, requestMeta, {
              coldStart,
              assetMs,
              loadMs: Date.now() - loadStarted,
            })
          }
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
          if (error instanceof DynamicLoadError)
            log.error('http.dynamic_load_failed', { error: error.cause })
          else log.error('http.unhandled', { error })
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

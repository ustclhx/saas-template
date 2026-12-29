import { plausibleSite, pvuvSite } from '@saas/config'
import { AppError, toErrorResponse } from '@saas/shared'
import { log, redactConsoleErrors, withLogContext } from '@saas/shared/log'
import { createStartHandler } from '@tanstack/react-start/server'
import { gateAdminRequest } from './features/admin/gate.ts'
import {
  gatePublicApiRequest,
  isPublicApiPath,
  normalizePublicApiNotFound,
} from './features/api-keys/gate.ts'
import { gateLocaleRequest } from './features/i18n/gate.ts'
import { localizeRequest } from './features/i18n/request.server.ts'
import { runPluginFetch } from './features/plugins/extensions.ts'
import { indexNowKeyFile } from './features/seo/indexnow-key.ts'
import { isPrivateRoute, localizedPrivatePaths } from './features/seo/private-paths.ts'
import { requestLogPath } from './features/seo/request-log-path.ts'
import { requestWebRuntime } from './node/request-runtime.ts'
import nodePlugins from './plugins.node-server.gen.ts'
import { withSecurityNonce } from './security-context.server.ts'
import { withSecurityHeaders } from './security-headers.ts'
import { LOCAL_DEMO } from './server/local-demo.ts'
import { renderPage } from './server/render.ts'
import { withRequestedPath } from './server/request-path.server.ts'
import { withWebRuntime } from './server/runtime.ts'
import { captureServerError } from './server/sentry.ts'
import { SENTRY_TEST_PATH, sentryTest } from './server/sentry-test.ts'
import { guardServerFnPath } from './server/server-fn-guard.ts'
import { isStaticFile, missingStaticFile } from './server/static-files.ts'
import { templateConfig } from './server/template-config.ts'

// 框架与第三方库直接写到控制台的异常也按结构化日志的规则脱敏
redactConsoleErrors()

// Router 已把 loader 错误转换为匹配状态，需在 SSR 响应前沿用 CF 的采集点。
const startHandler = guardServerFnPath(
  createStartHandler((context) => renderPage(context, captureServerError)),
)

const PRIVATE_ROUTES = localizedPrivatePaths(templateConfig.i18n)

export default {
  async fetch(request: Request): Promise<Response> {
    const runtime = requestWebRuntime(request)
    const nonce = crypto.randomUUID()
    const response = await withSecurityNonce(nonce, () =>
      withLogContext(
        { requestId: runtime.requestMeta.requestId, cfRay: runtime.requestMeta.cfRay },
        () =>
          withWebRuntime(runtime, async () => {
            const started = Date.now()
            const path = new URL(request.url).pathname
            try {
              // Nitro 已先查过静态文件，到这里的都是缺失的
              if (isStaticFile(request)) return missingStaticFile()
              if (path === SENTRY_TEST_PATH) return await sentryTest(request, runtime)
              // 启用插件（plugins.node-server.gen.ts）的前置处理先于网关与 Start，返回 Response 即结束
              let response =
                (LOCAL_DEMO ? undefined : await runPluginFetch(nodePlugins, request)) ??
                gatePublicApiRequest(request, templateConfig) ??
                indexNowKeyFile(request, templateConfig, runtime.config)
              if (!response) {
                response = await withRequestedPath(request, async () => {
                  const localized = gateLocaleRequest(await gateAdminRequest(request, runtime))
                  return localizeRequest(localized, runtime, () => startHandler(localized))
                })
              }
              const result = isPublicApiPath(path)
                ? await normalizePublicApiNotFound(response)
                : response
              log.info('http.request', {
                method: request.method,
                // 密钥文件地址只记模板，不把密钥写进日志
                path: requestLogPath(path),
                status: result.status,
                durationMs: Date.now() - started,
              })
              return result
            } catch (error) {
              runtime.observability?.captureError(error)
              if (error instanceof AppError) {
                const { status, body } = toErrorResponse(error)
                return Response.json(body, { status })
              }
              return new Response('Internal Server Error', { status: 500 })
            }
          }),
      ),
    )
    const { protocol, pathname } = new URL(request.url)
    const headers = withSecurityHeaders(response.headers, {
      https: protocol === 'https:',
      noindex: isPrivateRoute(pathname, PRIVATE_ROUTES),
      nonce,
      analyticsOrigin: plausibleSite(templateConfig.features.analytics, process.env)?.origin,
      clarity: Boolean(templateConfig.analytics.clarityProjectId.trim()),
      pvuv: pvuvSite(templateConfig.features.analytics, process.env) !== null,
      storageOrigin: process.env.S3_ENDPOINT,
    })
    headers.set('x-request-id', runtime.requestMeta.requestId)
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    })
  },
}

// 前置 Worker 入口（wrangler.front.jsonc），全站唯一的公开入口：静态页在这里直接返回，不等主程序启动。
// 顺序：请求编号 → 静态目录 → 项目闸门 → 预渲染页 → 其余原样转给主 Worker → 项目最终响应钩子。
// 不维护动态路径清单：查不到静态文件的都转发。保持轻量，不从 @saas/config 等包的根入口导入。
import { createCloudflareRequestMetadata } from '@saas/platform/cloudflare/request-metadata'
import { withLogContext } from '@saas/shared/log'
import { isPrivateRoute } from '../features/seo/private-paths.ts'
import {
  type FrontSecurity,
  withSecurityHeaders,
  withStaticSecurityHeaders,
} from '../security-headers.ts'
import { staticAsset } from '../server/cloudflare/assets.ts'
import {
  FRONT_COMMIT_HEADER,
  FRONT_VERSION_HEADER,
  formatFrontVersion,
} from '../server/front-version.ts'
import { isStaticFile } from '../server/static-files.ts'
import type { ProjectFrontConfig } from './config.project.ts'
import type { ProjectFinalize, ProjectGate, ProjectGateResult } from './contract.ts'
import { logFailure } from './error-log.ts'
import { finalizeResponse, gateProjectRequest, type ProjectFrontEnv } from './project.ts'
import { withResponseHeaders } from './response.ts'

/** 构建时注入（scripts/build-front.ts） */
declare const __FRONT_SECURITY__: FrontSecurity
declare const __FRONT_PROJECT__: ProjectFrontConfig

// 按约定的类型调用，不直接调用导入的实现：project.ts 是项目自有文件，参数比约定少的旧写法也要能通过类型检查
const gate: ProjectGate<ProjectFrontEnv> = gateProjectRequest
const finalize: ProjectFinalize<ProjectFrontEnv> = finalizeResponse

export default {
  fetch(request, env, ctx) {
    // 总是新生成并覆盖访客传来的 x-request-id：可被伪造，且会混入他人的检索结果
    const { requestId, cfRay } = createCloudflareRequestMetadata(request)
    return withLogContext({ requestId, cfRay }, async () => {
      const { response, toMain } = await respond(request, env, requestId)
      // WebSocket 升级不能重新构造，原样返回
      if (response.status === 101) return response
      const final = await finalized(response)
      // 5xx 只有原本就出自主 Worker 时才不算前置的错；项目钩子改出来的也算前置的
      return identified(request, final, final.status >= 500 && !(toMain && response.status >= 500))
    })

    async function finalized(response: Response) {
      try {
        return await finalize(request, response, {
          env,
          config: __FRONT_PROJECT__,
          // 后台工作失败时由这里记录；交给平台会把异常正文写进日志
          waitUntil: (promise) =>
            ctx.waitUntil(promise.catch((error) => logFailure('front.background_failed', error))),
        })
      } catch (error) {
        logFailure('front.finalize_failed', error)
        return response
      }
    }
  },
} satisfies ExportedHandler<ProjectFrontEnv>

/**
 * 健康接口的响应带上前置的提交，最后才写：覆盖主 Worker、项目钩子或访客带来的同名值。主 Worker 返回任何状态、转发失败、前置跳转时都带；
 * 前置自己出错（`ownFailure`）时不带，发布脚本据此先修前置。一律不缓存，免得旧标识被重放。
 */
function identified(request: Request, response: Response, ownFailure: boolean): Response {
  if (new URL(request.url).pathname !== '/api/health') return response
  const result = withResponseHeaders(response, { 'cache-control': 'no-store' })
  if (ownFailure) result.headers.delete(FRONT_COMMIT_HEADER)
  else result.headers.set(FRONT_COMMIT_HEADER, __APP_VERSION__)
  return result
}

/** `toMain` 表示响应来自主 Worker，或是转发主 Worker 失败 */
async function respond(
  request: Request,
  env: ProjectFrontEnv,
  requestId: string,
): Promise<{ response: Response; toMain: boolean }> {
  const { protocol, pathname } = new URL(request.url)
  const { privatePaths, ...policy } = __FRONT_SECURITY__
  const security = {
    ...policy,
    https: protocol === 'https:',
    noindex: isPrivateRoute(pathname, privatePaths),
  }
  let gated: ProjectGateResult
  try {
    // 静态目录与主 Worker 的顺序一致：不过闸门。到这里说明前置没有这个文件，或地址带转义（跳到规范地址）。
    // 没有时也要问主 Worker：发布途中它可能先有新文件，两边都没有才由它回不缓存的 404。
    if (!isStaticFile(request)) gated = await gate(request, env, __FRONT_PROJECT__)
  } catch (error) {
    logFailure('front.gate_failed', error)
    return { response: failure(500, 'Internal Server Error'), toMain: false }
  }
  try {
    // 闸门的响应或命中的静态文件；null 表示交给主 Worker
    const found =
      gated instanceof Response ? gated : await staticAsset(gated ?? request, env.ASSETS)
    if (found) {
      const response = await withStaticSecurityHeaders(found, security)
      response.headers.set('x-request-id', requestId)
      return { response, toMain: false }
    }
  } catch (error) {
    // 闸门给的响应无法加安全头时算闸门的错
    logFailure(gated instanceof Response ? 'front.gate_failed' : 'front.static_failed', error)
    return { response: failure(500, 'Internal Server Error'), toMain: false }
  }
  try {
    return { response: await env.MAIN.fetch(forwarded(request, env, requestId)), toMain: true }
  } catch (error) {
    // 主 Worker 自己会处理业务异常；走到这里说明它没能启动或被平台中止
    logFailure('front.main_unavailable', error)
    return { response: failure(503, 'Service Unavailable'), toMain: true }
  }

  function failure(status: number, text: string) {
    return new Response(text, {
      status,
      headers: withSecurityHeaders(
        { 'cache-control': 'no-store', 'x-request-id': requestId },
        security,
      ),
    })
  }
}

/** 只覆盖两个内部头；方法、地址、请求体、客户端 IP、地区、取消信号与不跟随重定向都随原请求保留 */
function forwarded(request: Request, env: ProjectFrontEnv, requestId: string): Request {
  const headers = new Headers(request.headers)
  const workerVersionId = env.CF_VERSION_METADATA?.id
  headers.set('x-request-id', requestId)
  headers.set(
    FRONT_VERSION_HEADER,
    formatFrontVersion({ version: __APP_VERSION__, ...(workerVersionId && { workerVersionId }) }),
  )
  return new Request(request, { headers })
}

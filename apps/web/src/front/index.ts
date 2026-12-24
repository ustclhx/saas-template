// 前置 Worker 入口（wrangler.front.jsonc），全站唯一的公开入口：静态页在这里直接返回，不等主程序启动。
// 顺序：请求编号 → 静态目录 → 项目闸门 → 预渲染页 → 其余原样转给主 Worker → 项目最终响应钩子。
// 不维护动态路径清单：查不到静态文件的都转发。保持轻量，不从 @saas/config 等包的根入口导入。
import { createCloudflareRequestMetadata } from '@saas/platform/cloudflare/request-metadata'
import { withLogContext } from '@saas/shared/log'
import {
  type FrontSecurity,
  withSecurityHeaders,
  withStaticSecurityHeaders,
} from '../security-headers.ts'
import { staticAsset } from '../server/cloudflare/assets.ts'
import { isStaticFile } from '../server/static-files.ts'
import type { ProjectGateResult } from './contract.ts'
import { logFailure } from './error-log.ts'
import { finalizeResponse, gateProjectRequest, type ProjectFrontEnv } from './project.ts'
import { withResponseHeaders } from './response.ts'
import { FRONT_COMMIT_HEADER, FRONT_VERSION_HEADER, formatFrontVersion } from './version-header.ts'

/** 构建时注入（scripts/build-front.ts） */
declare const __FRONT_SECURITY__: FrontSecurity

export default {
  fetch(request, env, ctx) {
    // 总是新生成并覆盖访客传来的 x-request-id：可被伪造，且会混入他人的检索结果
    const { requestId, cfRay } = createCloudflareRequestMetadata(request)
    return withLogContext({ requestId, cfRay }, async () => {
      const response = await respond(request, env, requestId)
      // WebSocket 升级不能重新构造，原样返回
      if (response.status === 101) return response
      return identified(request, await finalized(response))
    })

    async function finalized(response: Response) {
      try {
        return await finalizeResponse(request, response, {
          env,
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

/** 健康接口的响应带上前置的提交，最后才写：覆盖主 Worker、项目钩子或访客带来的同名值，出错与跳转时也有 */
function identified(request: Request, response: Response): Response {
  if (new URL(request.url).pathname !== '/api/health') return response
  return withResponseHeaders(response, { [FRONT_COMMIT_HEADER]: __APP_VERSION__ })
}

async function respond(request: Request, env: ProjectFrontEnv, requestId: string) {
  const security = { ...__FRONT_SECURITY__, https: new URL(request.url).protocol === 'https:' }
  let gated: ProjectGateResult
  try {
    // 静态目录与主 Worker 的顺序一致：不过闸门。到这里说明前置没有这个文件，或地址带转义（跳到规范地址）。
    // 没有时也要问主 Worker：发布途中它可能先有新文件，两边都没有才由它回不缓存的 404。
    if (!isStaticFile(request)) gated = await gateProjectRequest(request, env)
  } catch (error) {
    logFailure('front.gate_failed', error)
    return failure(500, 'Internal Server Error')
  }
  try {
    // 闸门的响应或命中的静态文件；null 表示交给主 Worker
    const found =
      gated instanceof Response ? gated : await staticAsset(gated ?? request, env.ASSETS)
    if (found) {
      const response = await withStaticSecurityHeaders(found, security)
      response.headers.set('x-request-id', requestId)
      return response
    }
  } catch (error) {
    // 闸门给的响应无法加安全头时算闸门的错
    logFailure(gated instanceof Response ? 'front.gate_failed' : 'front.static_failed', error)
    return failure(500, 'Internal Server Error')
  }
  try {
    return await env.MAIN.fetch(forwarded(request, env, requestId))
  } catch (error) {
    // 主 Worker 自己会处理业务异常；走到这里说明它没能启动或被平台中止
    logFailure('front.main_unavailable', error)
    return failure(503, 'Service Unavailable')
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

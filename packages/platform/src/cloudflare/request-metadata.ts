// 单独成子入口（@saas/platform/cloudflare/request-metadata）：只需要请求信息的入口不必带入数据库与队列适配。
import { newRequestId } from '@saas/shared/log'
import type { RequestMetadata } from '../capabilities.ts'

/** 仅可信 CF composition entry 调用；Node 不得把 cf-connecting-ip 作为客户端 IP。 */
export function createCloudflareRequestMetadata(request: Request): RequestMetadata {
  const cfRay = request.headers.get('cf-ray')
  return {
    requestId: newRequestId(),
    clientIp: request.headers.get('cf-connecting-ip'),
    ...(cfRay === null ? {} : { cfRay }),
  }
}

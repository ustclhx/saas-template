import { newRequestId } from '@saas/shared/log'
import type { RequestMetadata } from '../index.ts'

// 单独成模块并有自己的子路径：web Worker 入口在静态请求上也要用它，不能因此连带求值数据库驱动等适配器。

/** 仅可信 CF composition entry 调用；Node 不得把 cf-connecting-ip 作为客户端 IP。 */
export function createCloudflareRequestMetadata(request: Request): RequestMetadata {
  const cfRay = request.headers.get('cf-ray')
  return {
    requestId: newRequestId(),
    clientIp: request.headers.get('cf-connecting-ip'),
    ...(cfRay === null ? {} : { cfRay }),
  }
}

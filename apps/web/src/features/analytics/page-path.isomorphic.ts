import { isTokenAddress } from '@saas/shared/route-path'
import { createIsomorphicFn } from '@tanstack/react-start'
import { requestedPath, requestedSearch } from '../../server/request-path.server.ts'
import { sawTokenAddress } from './token-address.ts'

/**
 * pvuv 头部配置按哪个路径判断：服务端用访客实际请求的路径（守卫改写成 404 的应用区地址、没有对应页面的 `/s/…`
 * 只匹配根路由，路由给的路径是 `/`，不能用它判断）；拿不到时（预渲染等不经入口的渲染）退回路由路径。
 * 浏览器用地址栏路径，与加载门禁（pvuv.ts）看的是同一个地址。
 */
export const pvuvPagePath = createIsomorphicFn()
  .server((routePath: string) => requestedPath() ?? routePath)
  .client((_routePath: string) => window.location.pathname)

/**
 * head 是否输出 Cloudflare 脚本：到过带令牌地址的文档不输出（token-address.ts），服务端看本次请求的完整地址。
 * 文档里已有守门代码时照旧输出（脚本由它停住）：预渲染页带着 `?token=` 打开时，浏览器端的脚本列表才与服务端 HTML 一致，不会水合错位。
 */
export const cloudflareAllowed = createIsomorphicFn()
  .server((routePath: string) => !isTokenAddress(requestedPath() ?? routePath, requestedSearch()))
  .client((_routePath: string) => !sawTokenAddress() || '__cfBeacon' in window)

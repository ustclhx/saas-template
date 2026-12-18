import { createIsomorphicFn } from '@tanstack/react-start'
import { requestedPath } from '../../server/request-path.server.ts'

/**
 * pvuv 头部配置按哪个路径判断：服务端用访客实际请求的路径（守卫改写成 404 的应用区地址、没有对应页面的 `/s/…`
 * 只匹配根路由，路由给的路径是 `/`，不能用它判断）；拿不到时（预渲染等不经入口的渲染）退回路由路径。
 * 浏览器用地址栏路径，与加载门禁（pvuv.ts）看的是同一个地址。
 */
export const pvuvPagePath = createIsomorphicFn()
  .server((routePath: string) => requestedPath() ?? routePath)
  .client((_routePath: string) => window.location.pathname)

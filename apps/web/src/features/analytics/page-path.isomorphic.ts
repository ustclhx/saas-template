import { isTokenAddress } from '@saas/shared/route-path'
import { createIsomorphicFn } from '@tanstack/react-start'
import { requestedPath, requestedSearch } from '../../server/request-path.server.ts'

/**
 * pvuv 头部配置按哪个路径判断：服务端用访客实际请求的路径（守卫改写成 404 的应用区地址、没有对应页面的 `/s/…`
 * 只匹配根路由，路由给的路径是 `/`，不能用它判断）；拿不到时（预渲染等不经入口的渲染）退回路由路径。
 * 浏览器用地址栏路径，与加载门禁（pvuv.ts）看的是同一个地址。
 */
export const pvuvPagePath = createIsomorphicFn()
  .server((routePath: string) => requestedPath() ?? routePath)
  .client((_routePath: string) => window.location.pathname)

/**
 * 地址带令牌的情况（shared 的 isTokenAddress：分享页，以及重置密码、邀请等查询参数带令牌的地址）：`now` 为当前地址，
 * `seen` 为这份文档（一次整页加载）到过这种地址，在那里打开或站内后退回去都算。服务端只看本次请求。
 * 浏览器记在 window 上，整页加载才清掉：自己读地址的脚本（Cloudflare、Clarity、PostHog）之后都不再启动，
 * 它们先前记下的地址会随后续上报发出。Cloudflare 的守门代码（head.ts）也读这个标记。
 * `beacon` 为 head 是否输出 Cloudflare 脚本：文档里已有守门代码时照旧输出（脚本由它停住），预渲染页带着 `?token=` 打开时，
 * 浏览器端的脚本列表才与服务端 HTML 一致，不会水合错位。
 */
export const tokenAddressState = createIsomorphicFn()
  .server((routePath: string) => {
    const now = isTokenAddress(requestedPath() ?? routePath, requestedSearch())
    return { now, seen: now, beacon: !now }
  })
  .client((_routePath: string) => {
    const page = window as Window & { __sawTokenAddress?: boolean }
    const now = isTokenAddress(window.location.pathname, window.location.search)
    page.__sawTokenAddress ||= now
    const seen = page.__sawTokenAddress
    return { now, seen, beacon: !seen || '__cfBeacon' in page }
  })

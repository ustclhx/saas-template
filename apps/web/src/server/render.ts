import { defaultStreamHandler } from '@tanstack/react-start/server'
import { isAdminUnavailable } from '../features/admin/unavailable.ts'

type StreamContext = Parameters<typeof defaultStreamHandler>[0]

/**
 * Cloudflare 与 Node 入口共用的 SSR 渲染：Router 的 loader 错误已经转换为 SSR 匹配状态，不会再从 fetch 抛出，
 * 这里逐个上报。后台鉴权读不出数据库（isAdminUnavailable）时页面是可重试的「服务暂时不可用」，
 * 状态码改为 503（框架对路由错误一律给 500）；它不是代码错误，入口守卫已记录，不再上报。
 * 出错的页面一律 `no-store`：恢复后访客与爬虫再打开就是正常页面，不会拿到缓存里的错误页。
 */
export async function renderPage(context: StreamContext, capture: (error: unknown) => void) {
  let unavailable = false
  let failed = false
  for (const match of context.router.stores.matches.get()) {
    if (match.status !== 'error') continue
    failed = true
    if (isAdminUnavailable(match.error)) unavailable = true
    else capture(match.error)
  }
  const result = await defaultStreamHandler(context)
  const page = result instanceof Response ? result : result.response
  if (!failed && page.status < 500) return result
  // 结果可能是 Response，也可能是带流清理函数的 { response, dispose }：只换状态码与缓存头，保留流与清理
  const headers = new Headers(page.headers)
  headers.set('cache-control', 'no-store')
  const response = new Response(page.body, {
    ...(unavailable
      ? { status: 503, statusText: 'Service Unavailable' }
      : { status: page.status, statusText: page.statusText }),
    headers,
  })
  return result instanceof Response ? response : { ...result, response }
}

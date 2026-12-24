import { AsyncLocalStorage } from 'node:async_hooks'

/**
 * 访客实际请求的地址（守卫改写之前）。后台守卫与语言守卫会把 `/admin/…`、`/zh/app/…` 改写到不存在的路径再交给 Start，
 * 渲染时路由器只看得到改写后的地址；需要按访客地址判断的服务端逻辑（pvuv 头部配置、带令牌的地址）从这里读。
 * 值取自入口收到的请求地址，访客无法另行伪造。
 */
const addresses = new AsyncLocalStorage<URL>()

export const requestedPath = () => addresses.getStore()?.pathname
/** 访客请求的查询串（含开头的 `?`，没有时为空串），只用来判断地址是否带令牌 */
export const requestedSearch = () => addresses.getStore()?.search

export function withRequestedPath<T>(request: Request, handle: () => T): T {
  return addresses.run(new URL(request.url), handle)
}

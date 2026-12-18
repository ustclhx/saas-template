import { AsyncLocalStorage } from 'node:async_hooks'

/**
 * 访客实际请求的路径（守卫改写之前）。后台守卫与语言守卫会把 `/admin/…`、`/zh/app/…` 改写到不存在的路径再交给 Start，
 * 渲染时路由器只看得到改写后的地址；需要按访客地址判断的服务端逻辑（pvuv 头部配置）从这里读。
 * 值取自入口收到的请求地址，访客无法另行伪造。
 */
const paths = new AsyncLocalStorage<string>()

export const requestedPath = () => paths.getStore()

export function withRequestedPath<T>(request: Request, handle: () => T): T {
  return paths.run(new URL(request.url).pathname, handle)
}

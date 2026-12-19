// Server Function 原始调用的守卫：start.ts 请求中间件的最后一位，只处理框架判定为 server function 的请求
// （handlerType === 'serverFn'，路径与分发沿用框架），Cloudflare 与 Node 两个入口行为一致。
//
// TanStack Start 1.168 在请求不带 `x-tsr-serverFn: true` 时按「原始调用」处理（浏览器端调用总带这个头，
// 无 JS 的原生表单不带）：函数返回 null、字符串等既不是 Response 也不是对象的值时原样交回，
// 中间件链拿不到 Response，框架报 500。扫描器整页打开根布局函数的地址就会触发。这里只把「没有 Response」改回 400；
// 框架给出的任何 Response（函数返回的 Response 或跳转、序列化结果、函数或中间件报错）都原样返回。
//
// 地址里的函数 ID 为空或不存在时，框架直接抛错，由外层统一转成 500（扫描器常探 `/_serverFn/`、`/_serverFn//`）：
// - ID 为空（`/_serverFn/`、`/_serverFn//`）在请求中间件之前就抛出，中间件拦不到，由 guardServerFnPath
//   包在两个入口的 Start 处理外面、在交给框架之前回 404；
// - ID 不存在在框架查函数时抛出（函数代码与函数中间件的报错框架会自己转成 Response，不会走到这里），
//   guardServerFnCall 把这类抛错改回 404。
// `/_serverFn`（无尾斜杠）不算函数地址，照常走页面路由的 404。

import { log } from '@saas/shared/log'

const badRequest = () =>
  new Response('Bad Request', {
    status: 400,
    headers: { 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8' },
  })

const notFound = () =>
  new Response('Not Found', {
    status: 404,
    headers: { 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8' },
  })

// 与框架判定 server function 请求用的是同一个前缀（Start 插件构建时注入）；单测等未经插件时取框架默认值
const SERVER_FN_BASE: string = import.meta.env.TSS_SERVER_FN_BASE ?? '/_serverFn/'

/** 包住入口的 Start 处理：函数 ID 为空的地址在交给框架之前回 404。 */
export function guardServerFnPath<A extends unknown[]>(
  handler: (request: Request, ...rest: A) => Response | Promise<Response>,
): (request: Request, ...rest: A) => Response | Promise<Response> {
  return (request, ...rest) => {
    const { pathname } = new URL(request.url)
    if (pathname.startsWith(SERVER_FN_BASE) && !pathname.slice(SERVER_FN_BASE.length).split('/')[0])
      return notFound()
    return handler(request, ...rest)
  }
}

/** 包住框架的函数处理（请求中间件的 next）。 */
export async function guardServerFnCall<T extends { response: Response }>(
  next: () => T | Promise<T>,
): Promise<T | Response> {
  let result: T
  try {
    result = await next()
  } catch (error) {
    // 能抛到这里的只有框架按 ID 查函数失败（不存在、不允许从浏览器调用或函数模块加载失败）：
    // 函数自身的报错已被框架转成 Response。留一行日志，模块加载失败这类真故障不会悄悄变成 404
    log.warn('http.server_fn_unresolved', {
      errorName: error instanceof Error ? error.name : typeof error,
      message: error instanceof Error ? error.message : undefined,
    })
    return notFound()
  }
  // 类型上 response 必有，运行时原始调用返回非 Response 时为空
  const response: Response | undefined = result.response
  return response ? result : badRequest()
}

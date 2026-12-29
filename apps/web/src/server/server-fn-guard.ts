// Server Function 原始调用的守卫：start.ts 请求中间件的最后一位，只处理框架判定为 server function 的请求
// （handlerType === 'serverFn'，路径与分发沿用框架），Cloudflare 与 Node 两个入口行为一致。
//
// TanStack Start 1.168 在请求不带 `x-tsr-serverFn: true` 时按「原始调用」处理（浏览器端调用总带这个头，
// 无 JS 的原生表单不带）：函数返回 null、字符串等既不是 Response 也不是对象的值时原样交回，
// 中间件链拿不到 Response，框架报 500。扫描器整页打开根布局函数的地址就会触发。这里只把「没有 Response」改回 400；
// 框架给出的任何 Response（函数返回的 Response 或跳转、序列化结果、函数或中间件报错）守卫都不改动；
// 其中未知错误的内容在序列化时已由统一出口（public-error.ts）换成固定错误。
//
// 地址里的函数 ID 为空或不存在时，框架直接抛错，由外层统一转成 500（扫描器常探 `/_serverFn/`、`/_serverFn//`）：
// - ID 为空在请求中间件之前就抛出（start-server-core createStartHandler：`if (!serverFnId) throw`），中间件拦不到，
//   由 guardServerFnPath 包在两个入口的 Start 处理外面、在交给框架之前回 404。路径先经框架同一个
//   getNormalizedURL 解码规范化再判定，`/%5FserverFn/` 这类编码地址与框架看到的一致；
// - ID 不存在在框架查函数时抛出（handleServerAction 在 try 之前调用 getServerFnById），guardServerFnCall
//   只把解析器明确表示「没有这个函数」的错误改回 404；已登记函数的模块加载失败等其余错误原样抛回，仍是 5xx。
// `/_serverFn`（无尾斜杠）不算函数地址，照常走页面路由的 404。

import { log } from '@saas/shared/log'
import { getNormalizedURL } from '@tanstack/react-router/ssr/server'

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
    // 与框架判定函数 ID 用同一份规范化（先解码路径）；以 `//` 开头的地址框架会先 308 跳转，不在这里拦
    const { url, handledProtocolRelativeURL } = getNormalizedURL(request.url)
    const { pathname } = url
    if (
      !handledProtocolRelativeURL &&
      pathname.startsWith(SERVER_FN_BASE) &&
      !pathname.slice(SERVER_FN_BASE.length).split('/')[0]
    )
      return notFound()
    return handler(request, ...rest)
  }
}

/**
 * 框架解析器明确表示「没有这个函数」的错误。解析器抛的是普通 Error，只能按报错开头匹配：
 * - 生产构建：start-plugin-core start-compiler/server-fn-resolver-module.js 生成的 getServerFnById，
 *   `Server function info not found for <id>`（清单里没有）与 `Server function not accessible from client: <id>`；
 * - vite dev：start-compiler-plugin 的 ID 校验 `Invalid server function ID: <id>`。
 * 同一解析器的 `Server function module not resolved` / `module export not resolved` 以及模块 import 失败
 * 是已登记函数加载出错，不在其列。框架改了报错文字时 Node 生产冒烟（test/fixtures/production-node/http.node.ts）会失败。
 */
const UNKNOWN_SERVER_FN = [
  'Server function info not found for ',
  'Server function not accessible from client: ',
  'Invalid server function ID: ',
]
function isUnknownServerFn(error: unknown): boolean {
  return (
    error instanceof Error && UNKNOWN_SERVER_FN.some((prefix) => error.message.startsWith(prefix))
  )
}

/** 包住框架的函数处理（请求中间件的 next）。 */
export async function guardServerFnCall<T extends { response: Response }>(
  next: () => T | Promise<T>,
): Promise<T | Response> {
  let result: T
  try {
    result = await next()
  } catch (error) {
    if (!isUnknownServerFn(error)) throw error
    log.warn('http.server_fn_unresolved', { message: (error as Error).message })
    return notFound()
  }
  // 类型上 response 必有，运行时原始调用返回非 Response 时为空
  const response: Response | undefined = result.response
  return response ? result : badRequest()
}

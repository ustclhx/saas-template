import { AsyncLocalStorage } from 'node:async_hooks'

// Server Function 调用的守卫，作为最后一个请求中间件（start.ts）紧贴框架的函数处理：
// 路径匹配与请求类型沿用框架（handlerType === 'serverFn'），Cloudflare 与 Node 两个入口行为一致。
//
// 1. 原始调用没有返回 Response：TanStack Start 1.168 在请求不带 `x-tsr-serverFn: true` 时按「原始调用」处理
//    （浏览器端调用总带这个头，无 JS 的原生表单不带），函数返回 null、字符串等非 Response 值时原样交回，
//    中间件链拿不到 Response 报 500。扫描器整页打开根布局函数的地址就会触发。改回 400。
//    返回 Response 或跳转的原生表单（GET 与 POST）照常。
// 2. 请求体解码失败：框架在调用函数之前解码请求（表单、GET 的 payload 参数、JSON + Seroval），
//    失败时在同一个 catch 里按函数报错回 500（带 x-tss-serialized）。本中间件之后、首个函数中间件之前只有这段解码，
//    所以「全局函数中间件（start.ts）没有标记进入、却得到框架序列化的 500」就是解码失败，改回 400。
//    业务函数自己的报错、插件前置处理与其他中间件的 500 都不经过这个判断，原样保留。

const badRequest = () =>
  new Response('Bad Request', {
    status: 400,
    headers: { 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8' },
  })

interface ServerFnCall {
  entered: boolean
}

const calls = new AsyncLocalStorage<ServerFnCall>()

/** 全局函数中间件调用：本次调用已解码完请求、进入函数。 */
export function markServerFnEntered(): void {
  const call = calls.getStore()
  if (call) call.entered = true
}

/** 包住框架的函数处理（请求中间件的 next）；见文件头的两种情形。 */
export async function guardServerFnCall<T extends { response: Response }>(
  next: () => T | Promise<T>,
): Promise<T | Response> {
  const call: ServerFnCall = { entered: false }
  const result = await calls.run(call, next)
  // 类型上 response 必有，运行时原始调用返回非 Response 时为空
  const response: Response | undefined = result.response
  if (!response) return badRequest()
  if (
    !call.entered &&
    response.status === 500 &&
    response.headers.get('x-tss-serialized') === 'true'
  )
    return badRequest()
  return result
}

import { AsyncLocalStorage } from 'node:async_hooks'

// Server Function 请求的入口守卫，Cloudflare（server.ts）与 Node（server.node.ts）两条入口共用。
//
// TanStack Start 1.168 的浏览器端调用（start-client-core 的 serverFnFetcher）总是带 `x-tsr-serverFn: true`。
// 不带这个头时框架按「原始调用」处理：函数返回 null、字符串等非对象值会被原样交回，
// 中间件拿不到 Response 而报 500。扫描器把页面里看到的函数地址整页再打开一遍就会触发。
// 无头调用只有一种正当用途：无 JS 的 <form method="post" action={fn.url}> 表单提交（框架为此保留了原始调用路径），
// 所以这里只拦 GET / HEAD，不拦 POST。
//
// 请求体不是框架序列化格式（手写 JSON、坏 JSON、超长 payload）时，框架在进入函数之前解析失败，
// 却按函数报错回 500。这里用「本次请求是否进入过函数中间件」区分：没进入过就是请求格式错误，改回 400；
// 业务函数自己抛的错照旧。

const SERVER_FN_PREFIX = '/_serverFn/'

const badRequest = () =>
  new Response('Bad Request', {
    status: 400,
    headers: { 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8' },
  })

interface ServerFnCall {
  entered: boolean
}

const calls = new AsyncLocalStorage<ServerFnCall>()

/** 全局函数中间件（start.ts）调用：本次 /_serverFn 请求已进入函数（请求体解析成功）。 */
export function markServerFnEntered(): void {
  const call = calls.getStore()
  if (call) call.entered = true
}

/**
 * /_serverFn/ 请求先经这里再交给 Start：无框架头的 GET / HEAD 直接回 400，
 * 进入函数之前就失败（请求体解析错误）的 500 改为 400；其他请求原样交给 handle。
 */
export async function guardServerFnRequest(
  request: Request,
  handle: () => Promise<Response>,
): Promise<Response> {
  if (!new URL(request.url).pathname.startsWith(SERVER_FN_PREFIX)) return handle()
  const method = request.method.toUpperCase()
  const fromClient = request.headers.get('x-tsr-serverfn') === 'true'
  if (!fromClient && (method === 'GET' || method === 'HEAD')) return badRequest()
  const call: ServerFnCall = { entered: false }
  const response = await calls.run(call, handle)
  if (response.status !== 500 || call.entered) return response
  await response.body?.cancel()
  return badRequest()
}

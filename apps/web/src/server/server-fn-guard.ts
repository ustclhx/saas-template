// Server Function 原始调用的守卫：start.ts 请求中间件的最后一位，只处理框架判定为 server function 的请求
// （handlerType === 'serverFn'，路径与分发沿用框架），Cloudflare 与 Node 两个入口行为一致。
//
// TanStack Start 1.168 在请求不带 `x-tsr-serverFn: true` 时按「原始调用」处理（浏览器端调用总带这个头，
// 无 JS 的原生表单不带）：函数返回 null、字符串等既不是 Response 也不是对象的值时原样交回，
// 中间件链拿不到 Response，框架报 500。扫描器整页打开根布局函数的地址就会触发。这里只把「没有 Response」改回 400；
// 框架给出的任何 Response（函数返回的 Response 或跳转、序列化结果、函数或中间件报错）都原样返回。

const badRequest = () =>
  new Response('Bad Request', {
    status: 400,
    headers: { 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8' },
  })

/** 包住框架的函数处理（请求中间件的 next）。 */
export async function guardServerFnCall<T extends { response: Response }>(
  next: () => T | Promise<T>,
): Promise<T | Response> {
  const result = await next()
  // 类型上 response 必有，运行时原始调用返回非 Response 时为空
  const response: Response | undefined = result.response
  return response ? result : badRequest()
}

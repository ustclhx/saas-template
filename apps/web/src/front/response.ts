/**
 * 返回改了响应头的新响应，供项目的最终响应钩子使用。状态、状态文字与多个 Set-Cookie 都保留，不读取响应体；
 * `set-cookie` 是追加，其余同名头替换。
 */
export function withResponseHeaders(
  response: Response,
  changes: Readonly<Record<string, string>>,
): Response {
  const headers = new Headers(response.headers)
  for (const [name, value] of Object.entries(changes)) {
    if (name.toLowerCase() === 'set-cookie') headers.append(name, value)
    else headers.set(name, value)
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

import { indexNowKey, type TemplateConfig } from '@saas/config'

type IndexNowEnv = Parameters<typeof indexNowKey>[0]

/** 密钥文件响应：正文只有密钥；没有可用密钥时 404 */
export function indexNowKeyResponse(request: Request, env: IndexNowEnv): Response {
  const key = indexNowKey(env)
  if (!key) return new Response('Not Found', { status: 404 })
  return new Response(request.method === 'HEAD' ? null : key, {
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'public, max-age=300',
    },
  })
}

/**
 * IndexNow 标准密钥文件 `/<密钥>.txt`（docs/analytics.md §6）。原始路径与密钥逐字相同才返回，
 * 不解码、不忽略大小写；其余返回 null，由后续处理得到与其他不存在地址相同的 404。
 * 在两个入口的动态处理里判断而不建路由：不进入浏览器端路由表，也不与项目的根级动态路由争抢 `.txt` 地址。
 */
export function indexNowKeyFile(
  request: Request,
  config: Pick<TemplateConfig, 'marketing'>,
  env: IndexNowEnv,
): Response | null {
  if (!config.marketing.enabled || (request.method !== 'GET' && request.method !== 'HEAD'))
    return null
  const key = indexNowKey(env)
  return key && new URL(request.url).pathname === `/${key}.txt`
    ? indexNowKeyResponse(request, env)
    : null
}

import { indexNowKey, type TemplateConfig } from '@saas/config'

type IndexNowEnv = Parameters<typeof indexNowKey>[0]

/** 密钥文件响应：正文只有密钥；没有可用密钥时 404 */
export function indexNowKeyResponse(request: Request, env: IndexNowEnv): Response {
  const key = indexNowKey(env, new URL(request.url).host)
  if (!key) return new Response('Not Found', { status: 404 })
  return new Response(request.method === 'HEAD' ? null : key, {
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'public, max-age=300',
    },
  })
}

/**
 * IndexNow 标准密钥文件 `/<密钥>.txt`（docs/analytics.md §6）。原始路径与本域名的密钥逐字相同才返回，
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
  const { host, pathname } = new URL(request.url)
  const key = indexNowKey(env, host)
  return key && pathname === `/${key}.txt` ? indexNowKeyResponse(request, env) : null
}

/**
 * 请求日志与错误上报里的路径：形如 `/<密钥>.txt` 的地址（含大小写、百分号编码、语言前缀与尾斜杠变体，
 * 不论是否为当前密钥）一律记作 `/{key}.txt`；`/indexnow.txt` 与其他路径原样返回。
 */
export function requestLogPath(path: string): string {
  let decoded = path
  try {
    decoded = decodeURIComponent(path)
  } catch {
    // 非法编码按原文判断
  }
  const name = /^(?:\/[^/]+)?\/([a-z0-9-]{8,128})\.txt\/*$/i.exec(decoded)?.[1]
  return name && name.toLowerCase() !== 'indexnow' ? '/{key}.txt' : path
}

import { isMultiSite, resolveSiteByHost, type TemplateConfig } from '@saas/config'

/** 多站部署时从请求 Host（或 request.url）解析所属站点 ID；单站部署或未命中返回 null */
export function resolveRequestSite(
  config: Pick<TemplateConfig, 'sites'>,
  request?: Request | undefined,
  headers?: Headers | undefined,
): string | null {
  if (!isMultiSite(config)) return null
  const headerHost = headers?.get('host') ?? request?.headers.get('host')
  if (headerHost) {
    const matched = resolveSiteByHost(config, headerHost)
    if (matched) return matched
  }
  if (request?.url) {
    try {
      const urlHost = new URL(request.url).host
      if (urlHost) return resolveSiteByHost(config, urlHost)
    } catch {
      // 忽略非标准 URL
    }
  }
  return null
}

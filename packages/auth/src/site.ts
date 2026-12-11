import {
  isMultiSite,
  normalizeSiteHost,
  resolveSiteByHost,
  type TemplateConfig,
} from '@saas/config'
import { log } from '@saas/shared/log'

/**
 * 内部头：入口 `auth.handler` 检出 `Host` 头与 `request.url` 冲突时写入，始终先删客户端传值再由入口设置，
 * 避免冲突 `Host` 头既污染 Better Auth 动态 baseURL 又被下游归属解析误信。
 */
export const SITE_HOST_MISMATCH_HEADER = 'x-saas-auth-host-mismatch'

/** 检查 `request.url` 与 `Host` 头是否冲突；冲突时返回规范化后的两侧主机名 */
export function detectSiteHostMismatch(
  request: Request,
): { readonly urlHost: string; readonly headerHost: string } | null {
  const headerHostRaw = request.headers.get('host')
  if (!headerHostRaw || headerHostRaw.trim() === '') return null
  let urlHostRaw: string
  try {
    urlHostRaw = new URL(request.url).host
  } catch {
    return null
  }
  const urlHost = normalizeSiteHost(urlHostRaw)
  const headerHost = normalizeSiteHost(headerHostRaw)
  if (!urlHost || headerHost !== urlHost) {
    return { urlHost, headerHost }
  }
  return null
}

/**
 * 多站部署时解析请求归属站点 ID：
 * - 若可信入口直接传入 `trustedSite`（须在已配置站点中），优先采用；
 * - 若存在 `request?.url`，以 `request.url` 的主机名为准；当 `Host` 头同时存在且规范化后与 `request.url`
 *   冲突时（含入口写入的冲突标记），直接拒绝并返回 `null` 且记录告警，绝不信任冲突头；
 * - 仅当无 `request`（服务端直接调用）时，回落读取 `headers.get('host')`。
 * 单站部署或未命中返回 `null`。
 */
export function resolveRequestSite(
  config: Pick<TemplateConfig, 'sites'>,
  request?: Request | undefined,
  headers?: Headers | undefined,
  trustedSite?: string | null | undefined,
): string | null {
  if (!isMultiSite(config)) return null
  if (typeof trustedSite === 'string' && Object.hasOwn(config.sites, trustedSite)) {
    return trustedSite
  }
  const effectiveHeaders = headers ?? request?.headers
  if (effectiveHeaders?.get(SITE_HOST_MISMATCH_HEADER) === '1') return null
  const headerHostRaw = headers?.get('host') ?? request?.headers.get('host')
  if (request?.url) {
    let urlHostRaw: string
    try {
      urlHostRaw = new URL(request.url).host
    } catch {
      return null
    }
    const urlHost = normalizeSiteHost(urlHostRaw)
    if (!urlHost) return null
    if (headerHostRaw && headerHostRaw.trim() !== '') {
      const headerHost = normalizeSiteHost(headerHostRaw)
      if (headerHost !== urlHost) {
        log.warn('auth.site_host_mismatch', { urlHost, headerHost })
        return null
      }
    }
    return resolveSiteByHost(config, urlHostRaw)
  }
  if (headerHostRaw) return resolveSiteByHost(config, headerHostRaw)
  return null
}

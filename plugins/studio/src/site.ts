import { isMultiSite, resolveSiteByHost, type TemplateConfig } from '@saas/config'

export const DEFAULT_STUDIO_SITE = 'default'

export type StudioSiteOrigins = Readonly<Record<string, string>>

export function resolveStudioSite(
  requestOrigin: string,
  appUrl: string,
  sites?: StudioSiteOrigins,
  templateSites?: Pick<TemplateConfig, 'sites'>,
): { key: string; origin: string } | null {
  const match = Object.entries(sites ?? {}).find(([, origin]) => requestOrigin === origin)
  if (match) return { key: match[0], origin: match[1] }
  // 多站部署且未命中自定义 plugins.studio.sites 时，直接沿用模板顶层 sites 站点键，
  // 让作品写入、审核队列与待处理使用同一套站点标识。
  if (templateSites && isMultiSite(templateSites)) {
    try {
      const host = new URL(requestOrigin).host
      const siteId = resolveSiteByHost(templateSites, host)
      return siteId ? { key: siteId, origin: requestOrigin } : null
    } catch {
      return null
    }
  }
  const origin = studioSiteOrigin(DEFAULT_STUDIO_SITE, appUrl, sites)
  return origin && (!sites || requestOrigin === origin)
    ? { key: DEFAULT_STUDIO_SITE, origin }
    : null
}

export function studioSiteOrigin(
  key: string,
  appUrl: string,
  sites?: StudioSiteOrigins,
  templateSites?: Pick<TemplateConfig, 'sites'>,
): string | undefined {
  if (sites && Object.hasOwn(sites, key)) return sites[key]
  if (templateSites && isMultiSite(templateSites)) {
    const decl = Object.hasOwn(templateSites.sites, key) ? templateSites.sites[key] : undefined
    const primaryHost = decl?.hosts[0]
    if (!primaryHost) return undefined
    const protocol = new URL(appUrl).protocol
    return `${protocol}//${primaryHost}`
  }
  if (key !== DEFAULT_STUDIO_SITE) return undefined
  const origin = new URL(appUrl).origin
  // 显式将 APP_URL 分配给其他站点时，默认站点不能共用该缓存地址。
  return Object.values(sites ?? {}).includes(origin) ? undefined : origin
}

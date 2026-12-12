import { isMultiSite, resolveSiteByHost, type TemplateConfig } from '@saas/config'
import { AppError } from '@saas/shared'

export const DEFAULT_STUDIO_SITE = 'default'

export type StudioSiteOrigins = Readonly<Record<string, string>>

/** 多站模式下解析主站键：优先匹配 `appUrl` 主机对应的顶层站点，否则回落到首个已配置站点（绝不返回保留键 `default`） */
export function primaryStudioSiteKey(
  appUrl: string,
  templateSites?: Pick<TemplateConfig, 'sites'>,
): string | null {
  if (!templateSites || !isMultiSite(templateSites)) return null
  try {
    const matched = resolveSiteByHost(templateSites, new URL(appUrl).host)
    if (matched) return matched === DEFAULT_STUDIO_SITE ? null : matched
  } catch {
    // 非法 appUrl 退回首个非保留配置站点
  }
  return Object.keys(templateSites.sites).find((id) => id !== DEFAULT_STUDIO_SITE) ?? null
}

/**
 * 公开读取（画廊、详情、站点地图、公开媒体、举报）允许匹配的作品站点键列表：
 * 启用顶层多站后，主站同时兼容历史 `site = 'default'` 公开作品，其余分站只读本站键。
 */
export function studioSiteReadKeys(
  key: string,
  appUrl: string,
  templateSites?: Pick<TemplateConfig, 'sites'>,
): readonly string[] {
  if (
    key !== DEFAULT_STUDIO_SITE &&
    templateSites &&
    isMultiSite(templateSites) &&
    primaryStudioSiteKey(appUrl, templateSites) === key
  ) {
    return [key, DEFAULT_STUDIO_SITE]
  }
  return [key]
}

export function resolveStudioSite(
  requestOrigin: string,
  appUrl: string,
  sites?: StudioSiteOrigins,
  templateSites?: Pick<TemplateConfig, 'sites'>,
): { key: string; origin: string } | null {
  const multi = Boolean(templateSites && isMultiSite(templateSites))
  const match = Object.entries(sites ?? {}).find(
    ([key, origin]) =>
      requestOrigin === origin && (!multi || Object.hasOwn(templateSites?.sites ?? {}, key)),
  )
  if (match) return { key: match[0], origin: match[1] }
  // 多站部署且未命中自定义 plugins.studio.sites 时，直接沿用模板顶层 sites 站点键，
  // 让作品写入、审核队列与待处理使用同一套站点标识。
  if (multi && templateSites) {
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

/**
 * 发布作品时解析目标站点键：多站部署（或显式配置 `plugins.studio.sites`）下未登记 Host 返回明确错误，
 * 绝不静默回落到 `'default'`。
 */
export function resolveStudioPublishSite(
  requestOrigin: string,
  appUrl: string,
  sites?: StudioSiteOrigins,
  templateSites?: Pick<TemplateConfig, 'sites'>,
): string {
  const resolved = resolveStudioSite(requestOrigin, appUrl, sites, templateSites)
  if (resolved) return resolved.key
  throw new AppError(
    'STUDIO_UNKNOWN_SITE',
    'Publishing is not allowed from an unregistered site host',
    { status: 400, expose: true },
  )
}

export function studioSiteOrigin(
  key: string,
  appUrl: string,
  sites?: StudioSiteOrigins,
  templateSites?: Pick<TemplateConfig, 'sites'>,
): string | undefined {
  const multi = Boolean(templateSites && isMultiSite(templateSites))
  if (multi && templateSites) {
    // 顶层多站禁止使用保留键 `default`；此处直接把历史 `default` 映射到主站键，不做递归调用，彻底消除栈溢出风险
    const targetKey =
      key === DEFAULT_STUDIO_SITE ? primaryStudioSiteKey(appUrl, templateSites) : key
    if (!targetKey || targetKey === DEFAULT_STUDIO_SITE) return undefined
    if (sites && Object.hasOwn(sites, targetKey) && Object.hasOwn(templateSites.sites, targetKey)) {
      return sites[targetKey]
    }
    const decl = Object.hasOwn(templateSites.sites, targetKey)
      ? templateSites.sites[targetKey]
      : undefined
    const primaryHost = decl?.hosts[0]
    if (!primaryHost) return undefined
    const protocol = new URL(appUrl).protocol
    return `${protocol}//${primaryHost}`
  }
  if (sites && Object.hasOwn(sites, key)) {
    return sites[key]
  }
  if (key !== DEFAULT_STUDIO_SITE) return undefined
  const origin = new URL(appUrl).origin
  // 显式将 APP_URL 分配给其他站点时，默认站点不能共用该缓存地址。
  return Object.values(sites ?? {}).includes(origin) ? undefined : origin
}

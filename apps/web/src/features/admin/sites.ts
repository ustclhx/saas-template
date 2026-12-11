import { configuredSiteIds, isMultiSite, type TemplateConfig, UNASSIGNED_SITE } from '@saas/config'
import { AppError } from '@saas/shared'
import { z } from 'zod'
import { templateConfig } from '../../server/template-config.ts'

export const adminSiteSchema = z.string().min(1).max(32)

/**
 * 校验后台与 MCP 传入的 `site` 参数：
 * 仅多站部署允许传 `site`，且必须是 `template.config.ts` 中已声明的站点键（拒绝 `'all'`、`'__unassigned__'` 与未知键）。
 */
export function assertAdminSite(
  site: string,
  config: Pick<TemplateConfig, 'sites'> = templateConfig,
): string {
  if (
    !isMultiSite(config) ||
    site === 'all' ||
    site === UNASSIGNED_SITE ||
    !Object.hasOwn(config.sites, site)
  ) {
    throw new AppError('INVALID_TOOL_ARGUMENTS', `Unknown or unconfigured site: ${site}`, {
      status: 400,
    })
  }
  return site
}

/** 可选 `site` 参数校验；省略时返回 `undefined` */
export function optionalAdminSite(
  site: string | undefined,
  config: Pick<TemplateConfig, 'sites'> = templateConfig,
): string | undefined {
  return site === undefined ? undefined : assertAdminSite(site, config)
}

export interface ConfiguredSiteInfo {
  id: string
  name: string
  names?: Record<string, string>
  host: string
  hosts: string[]
}

/** 列出当前部署声明的业务站点清单（供 MCP `sites.list` 与 `metrics.dashboard_by_site` 共用） */
export function listConfiguredSites(config: Pick<TemplateConfig, 'sites'> = templateConfig): {
  multiSite: boolean
  sites: ConfiguredSiteInfo[]
} {
  const multiSite = isMultiSite(config)
  if (!multiSite) return { multiSite: false, sites: [] }
  const sites = configuredSiteIds(config).map((id) => {
    const decl = config.sites[id]
    if (!decl) throw new Error(`Missing site declaration for ${id}`)
    return {
      id,
      name: decl.name,
      ...(decl.names ? { names: { ...decl.names } } : {}),
      host: decl.hosts[0] ?? '',
      hosts: [...decl.hosts],
    }
  })
  return { multiSite: true, sites }
}

import { isMultiSite, type PluginCheckConfig } from '@saas/config'
import { z } from 'zod'
import { STUDIO_KINDS } from './kinds.ts'
import { DEFAULT_STUDIO_SITE } from './site.ts'

export const DEFAULT_PUBLISH_DAILY_LIMIT = 20

export const studioConfigSchema = z.strictObject({
  kinds: z.array(z.enum(STUDIO_KINDS)).default([...STUDIO_KINDS]),
  publishDailyLimit: z.int().positive().default(DEFAULT_PUBLISH_DAILY_LIMIT),
  reportHideThreshold: z.int().positive().default(3),
  galleryPageSize: z.int().positive().default(24),
  sites: z
    .record(
      z.string().min(1),
      z.url({ protocol: /^https?$/ }).pipe(
        z.string().refine((url) => new URL(url).origin === url, {
          message: 'Use an origin without a path, query or trailing slash',
        }),
      ),
    )
    .refine((sites) => new Set(Object.values(sites)).size === Object.keys(sites).length, {
      message: 'Each Studio site must have its own origin',
    })
    .optional(),
})

/** 多站部署下校验 `plugins.studio.sites` 的键必须是顶层 `sites` 的子集且不得使用保留键 `default`，避免写出无法作为 MCP 参数的归属 */
export function validateStudioConfig(parsed: unknown, config: PluginCheckConfig): string[] {
  const studio = parsed as { sites?: Readonly<Record<string, string>> }
  if (!studio.sites || !config.sites || !isMultiSite({ sites: config.sites })) return []
  const configured = Object.keys(config.sites)
  const errors: string[] = []
  for (const key of Object.keys(studio.sites)) {
    if (key === DEFAULT_STUDIO_SITE) {
      errors.push("plugins.studio.sites.default: 'default' 是保留键，请换一个站点 ID")
    } else if (!Object.hasOwn(config.sites, key)) {
      errors.push(
        `plugins.studio.sites.${key}: must match a site ID declared in top-level sites (configured: ${configured.join(', ')})`,
      )
    }
  }
  return errors
}

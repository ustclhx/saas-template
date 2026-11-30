import { getSetting, type SettingsContext } from '@saas/db'
import { AppError } from '@saas/shared'
import { log } from '@saas/shared/log'
import { getMediaProviderCatalogEntry } from './catalog.ts'

// 运行时设置 ai.mediaProviders（add-media-provider-fallback D9）：
// 模板配置给默认，运行时设置覆盖启用，密钥决定「已配置」。启用列表只约束新任务与新尝试。
// 核心 web 也使用本模块，只能依赖轻量的 catalog.ts，不能引用 registry.ts（见 catalog.ts）。

// 同一 isolate / 进程内每个未登记 ID 只告警一次，避免每次受理都刷日志
const warnedUnknownIds = new Set<string>()

/**
 * 读取启用的媒体服务商：设置为 null 时沿用 `defaults`（模板配置），忽略未登记的 ID；
 * 数据库读取失败时按默认列表处理，不让设置读取故障阻断受理或在途任务。
 */
export async function readEnabledMediaProviders(
  ctx: SettingsContext,
  defaults: readonly string[],
): Promise<readonly string[]> {
  let stored: readonly string[] | null
  try {
    stored = await getSetting(ctx, 'ai.mediaProviders')
  } catch (error) {
    log.error('ai.media.providers_setting_unavailable', { error, fallback: 'template' })
    return defaults
  }
  if (stored === null) return defaults
  return stored.filter((id) => {
    if (getMediaProviderCatalogEntry(id)) return true
    if (!warnedUnknownIds.has(id)) {
      warnedUnknownIds.add(id)
      log.warn('ai.media.providers_setting_unknown_id', { provider: id })
    }
    return false
  })
}

/** 写入校验：拒绝未登记的服务商 ID 并指出该 ID；后台设置页与 Admin MCP 共用。 */
export function assertKnownMediaProviders(ids: readonly string[] | null): void {
  const unknown = ids?.find((id) => !getMediaProviderCatalogEntry(id))
  if (unknown !== undefined)
    throw new AppError('INVALID_SETTING_VALUE', `Unknown media provider: ${unknown}`, {
      status: 400,
    })
}

/** 测试用：重置「每个 ID 只告警一次」的记录。 */
export function resetUnknownMediaProviderWarnings() {
  warnedUnknownIds.clear()
}

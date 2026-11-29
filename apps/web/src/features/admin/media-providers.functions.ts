import { log } from '@saas/shared/log'
import { createServerFn } from '@tanstack/react-start'
import { getWebRuntime } from '../../server/runtime.ts'
import { withAdminAction } from './action.server.ts'
import { adminMiddleware } from './admin.functions.ts'
import {
  MEDIA_PROVIDERS_SETTING_KEY,
  mediaProvidersInput,
  readAdminMediaProviderSetting,
} from './media-providers.ts'
import { invalidateRuntimeSettings, writeRuntimeSetting } from './settings.ts'

/** 「已配置」与媒体受理使用同一份运行时环境（密钥与 Workers AI 绑定）。 */
function mediaProviderEnv() {
  const ai = getWebRuntime().ai
  if (ai?.available !== true) return {}
  return {
    ...ai.value.config,
    ...(ai.value.workersAi.available ? { AI: ai.value.workersAi.value } : {}),
  }
}

export const getAdminMediaProviders = createServerFn({ method: 'GET' })
  .middleware([adminMiddleware])
  .handler(({ context }) => readAdminMediaProviderSetting(context.db, mediaProviderEnv()))

/** 与 MCP settings.set 同一写入路径：形状校验、未登记 ID 拒绝、加锁与同事务审计。 */
export const saveAdminMediaProviders = createServerFn({ method: 'POST' })
  .middleware([adminMiddleware])
  .inputValidator(mediaProvidersInput)
  .handler(async ({ context, data }) => {
    const entries = [[MEDIA_PROVIDERS_SETTING_KEY, data.providers]] as const
    await withAdminAction(context, { name: 'setting.update', input: { entries } }, (scope) =>
      writeRuntimeSetting(scope, MEDIA_PROVIDERS_SETTING_KEY, data.providers),
    )
    try {
      await invalidateRuntimeSettings(getWebRuntime().cache, [MEDIA_PROVIDERS_SETTING_KEY])
    } catch (error) {
      log.error('admin.settings_cache_invalidation_failed', {
        error,
        actorUserId: context.admin.id,
      })
      return { ok: false as const, error: 'cache' as const }
    }
    log.info('admin.media_providers_updated', { actorUserId: context.admin.id })
    return { ok: true as const }
  })

import { type MediaProviderEnv, mediaProviderCatalog } from '@saas/ai'
import { getMediaProviders } from '@saas/config'
import type { Database } from '@saas/db'
import { z } from 'zod'
import { templateConfig } from '../../server/template-config.ts'
import { readRuntimeSetting } from './settings.ts'

// 运行时设置页的「媒体服务商」分组（add-media-provider-fallback D9、任务 9.2）。
// 只列已登记的服务商与是否已配置密钥，不回显任何密钥值；保存经 writeRuntimeSetting 校验未登记 ID。

export const MEDIA_PROVIDERS_SETTING_KEY = 'ai.mediaProviders'

export interface AdminMediaProviderOption {
  readonly id: string
  readonly kinds: readonly ('image' | 'video')[]
  /** 密钥 / 绑定是否齐全，只报是否 */
  readonly configured: boolean
}

export interface AdminMediaProviderSetting {
  /** null 表示沿用模板配置 */
  readonly value: readonly string[] | null
  /** 已存值不符合当前定义，正在使用默认值 */
  readonly fallback: boolean
  /** template.config.ts 的默认列表 */
  readonly defaults: readonly string[]
  readonly providers: readonly AdminMediaProviderOption[]
}

/** 未启用 media 插件时返回 null，页面不显示该分组。 */
export async function readAdminMediaProviderSetting(
  db: Database,
  env: MediaProviderEnv,
): Promise<AdminMediaProviderSetting | null> {
  if (!templateConfig.plugins.media) return null
  const { value, source } = await readRuntimeSetting(db, MEDIA_PROVIDERS_SETTING_KEY)
  return {
    value: value as readonly string[] | null,
    fallback: source === 'fallback',
    defaults: getMediaProviders(templateConfig),
    // 只用轻量目录：核心 web 引用服务商注册表会把适配器打进关闭 media 插件的产物
    providers: mediaProviderCatalog.map((entry) => ({
      id: entry.id,
      kinds: entry.supportedKinds,
      configured: entry.isConfigured(env),
    })),
  }
}

export const mediaProvidersInput = z.object({
  providers: z.array(z.string().max(64)).max(32).nullable(),
})

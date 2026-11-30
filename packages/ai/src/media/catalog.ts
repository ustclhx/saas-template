import type { MediaProviderId } from '@saas/config'
import type { WorkersAiBinding } from './workers-ai.ts'

// 媒体服务商目录：只含 ID、支持的类型和「是否已配置」判断，不引用任何适配器与输出主机。
// 核心 web（后台设置、模型页、ai.mediaProviders 校验）只能用本模块；适配器、输出主机与创建逻辑在
// registry.ts，只供 media 插件与 jobs 使用。关闭 media 插件的项目构建产物因此不含服务商实现
// （create-project.verify 的产物扫描与 scripts/check-media-imports.mjs 守护，#391）。

export interface MediaProviderEnv {
  readonly FAL_KEY?: string
  readonly AI?: WorkersAiBinding
  readonly MEDIA_WEBHOOK_SECRET?: string
  readonly KIE_API_KEY?: string
  /** kie 设置页的 webhookHmacKey，用于回调验签。 */
  readonly KIE_WEBHOOK_SECRET?: string
  readonly REPLICATE_API_TOKEN?: string
  readonly REPLICATE_WEBHOOK_SECRET?: string
}

export interface MediaProviderCatalogEntry {
  readonly id: MediaProviderId
  readonly synchronous: boolean
  readonly supportedKinds: readonly ('image' | 'video')[]
  isConfigured(env: MediaProviderEnv): boolean
}

export const mediaProviderCatalog: readonly MediaProviderCatalogEntry[] = [
  {
    id: 'fal',
    synchronous: false,
    supportedKinds: ['image', 'video'],
    isConfigured: (env) => Boolean(env.FAL_KEY),
  },
  {
    id: 'replicate',
    synchronous: false,
    supportedKinds: ['image', 'video'],
    // 回调必须验签，缺少 webhook 密钥时不能安全接收结果，两者都有才算已配置。
    isConfigured: (env) => Boolean(env.REPLICATE_API_TOKEN && env.REPLICATE_WEBHOOK_SECRET),
  },
  {
    id: 'workers-ai',
    synchronous: true,
    supportedKinds: ['image'],
    isConfigured: (env) => Boolean(env.AI),
  },
  {
    // 默认不在 template.config.ts 启用；条款风险与建议用途见 docs/06-ai.md。
    id: 'kie',
    synchronous: false,
    supportedKinds: ['image', 'video'],
    // 回调验签密钥缺失时无法区分伪造回调，与 API key 一起视为必需。
    isConfigured: (env) => Boolean(env.KIE_API_KEY && env.KIE_WEBHOOK_SECRET),
  },
]

export function getMediaProviderCatalogEntry(id: string): MediaProviderCatalogEntry | undefined {
  return mediaProviderCatalog.find((entry) => entry.id === id)
}

import type { MediaProviderId } from '@saas/config'
import { AppError } from '@saas/shared'
import {
  type MediaProviderCatalogEntry,
  type MediaProviderEnv,
  mediaProviderCatalog,
} from './catalog.ts'
import { createFalMediaProvider } from './fal.ts'
import { createKieMediaProvider, isKieUnifiedModel, KIE_OUTPUT_HOSTS } from './kie.ts'
import type { TaskMediaProvider } from './provider.ts'
import { createReplicateMediaProvider, REPLICATE_OUTPUT_HOSTS } from './replicate.ts'
import { createWorkersAiMediaProvider } from './workers-ai.ts'

// 在目录（catalog.ts）的 ID、类型与配置判断之上补充输出主机与适配器；核心 web 不引用本模块。
export interface MediaProviderDefinition extends MediaProviderCatalogEntry {
  readonly outputHosts: readonly string[]
  create(env: MediaProviderEnv, options: { modelId: string }): TaskMediaProvider
}

type MediaProviderImplementation = Pick<MediaProviderDefinition, 'outputHosts' | 'create'>

const implementations: Record<MediaProviderId, MediaProviderImplementation> = {
  fal: {
    // fal 官方 API 示例与现有夹具的主机；只允许精确主机名。
    outputHosts: ['fal.media', 'v3.fal.media', 'v3b.fal.media'],
    create(env, { modelId }) {
      if (!env.FAL_KEY) throw unavailable()
      return createFalMediaProvider({ apiKey: env.FAL_KEY, modelId, fetch: globalThis.fetch })
    },
  },
  replicate: {
    outputHosts: REPLICATE_OUTPUT_HOSTS,
    create(env, { modelId }) {
      if (!env.REPLICATE_API_TOKEN || !env.REPLICATE_WEBHOOK_SECRET) throw unavailable()
      return createReplicateMediaProvider({
        apiToken: env.REPLICATE_API_TOKEN,
        webhookSecret: env.REPLICATE_WEBHOOK_SECRET,
        modelId,
        fetch: globalThis.fetch,
      })
    },
  },
  'workers-ai': {
    outputHosts: [],
    create(env, { modelId }) {
      if (!env.AI) throw unavailable()
      return createWorkersAiMediaProvider({ binding: env.AI, modelId })
    },
  },
  kie: {
    outputHosts: KIE_OUTPUT_HOSTS,
    create(env, { modelId }) {
      if (!env.KIE_API_KEY || !env.KIE_WEBHOOK_SECRET) throw unavailable()
      if (!isKieUnifiedModel(modelId))
        throw new AppError('MODEL_UNAVAILABLE', 'kie.ai model is not supported', { status: 404 })
      return createKieMediaProvider({
        apiKey: env.KIE_API_KEY,
        webhookSecret: env.KIE_WEBHOOK_SECRET,
        modelId,
        fetch: globalThis.fetch,
      })
    },
  },
}

// 纯标注：未被引用时打包器可整体移除本模块（关闭 media 插件的项目不含适配器）
export const mediaProviderDefinitions: readonly MediaProviderDefinition[] =
  /* @__PURE__ */ mediaProviderCatalog.map((entry) => ({ ...entry, ...implementations[entry.id] }))

function unavailable() {
  return new AppError('AI_PROVIDER_NOT_CONFIGURED', 'Media provider is not configured', {
    status: 503,
  })
}

export function getMediaProviderDefinition(id: string): MediaProviderDefinition | undefined {
  return mediaProviderDefinitions.find((definition) => definition.id === id)
}

export function getMediaOutputHosts(id: string): readonly string[] {
  return getMediaProviderDefinition(id)?.outputHosts ?? []
}

export function requireMediaProviderDefinition(
  id: string,
  env: MediaProviderEnv,
  enabledProviders: readonly string[] = mediaProviderDefinitions.map((definition) => definition.id),
): MediaProviderDefinition {
  const definition = getMediaProviderDefinition(id)
  if (!definition || !enabledProviders.includes(id))
    throw new AppError('MODEL_UNAVAILABLE', 'Media provider is not enabled', { status: 404 })
  if (!definition.isConfigured(env)) throw unavailable()
  return definition
}

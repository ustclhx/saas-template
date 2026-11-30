import type { AcceptanceFaultMode, ModelFallback, Pricing } from '@saas/ai'
import templateConfig from '../../../../template.config.ts'
import {
  deepseekCall,
  deepseekToken,
  FAILOVER_MODELS,
  type FailoverModelDefinition,
  falImage,
  templateSchema,
  workersImage,
} from './models.ts'

/** 故障套件场景：前七个媒体与四个文本场景为原矩阵，其余为服务商切换（D11）。 */
export type FaultScenarioMode = AcceptanceFaultMode | 'agent-unavailable'

export interface FaultModelDefinition {
  key: string
  kind: 'text' | 'image'
  provider: string
  providerModelId: string
  pricing: Pricing
  sort: number
  params: Record<string, unknown>
  paramsSchema: Record<string, unknown>
  mode: FaultScenarioMode
  supportsTools?: boolean
  /** 场景 ID；省略时为 `<mode>-<计费方式>`（原矩阵）。 */
  scenario?: string
  /** 主模型的备用链（Admin 模型编辑页「Fallback models」），引用 FAILOVER_MODELS 中的 key。 */
  fallbacks?: readonly ModelFallback[]
  /** 切换场景的预期：备用所属服务商与切换原因。 */
  failover?: {
    fallbackKey: string
    fallbackProvider: string
    /** 主尝试的失败分类；`unavailable` 时主模型未被调用。 */
    primaryFailure: 'rate_limited' | 'provider_error' | 'unavailable'
    outcome: 'succeeded' | 'failed'
    /** 提交时经后台设置临时从 ai.mediaProviders 移除的服务商（备用全部不可用），结束时恢复原值。 */
    removeProvider?: string
    /** 失败场景中备用在受理时被跳过的原因；省略时为 `unavailable`。 */
    skipped?: { failureKind: 'unavailable' | 'rejected_input'; code?: string; params?: string[] }
    /**
     * 受理时冻结的备用候选参数（`input.failover.candidates` 中备用那一项）应含的换算结果，
     * 键为备用原生字段，值为换算后的取值；证据只记这些字段，不记提示词。
     */
    candidateParams?: Record<string, string | number | boolean>
  }
}

const mediaModes = [
  'workers-error',
  'workers-timeout',
  'fal-callback-lost',
  'fal-callback-early',
  'fal-submit-response-lost',
  'fal-provider-error',
  'fal-timeout',
] as const

export const FAULT_MODELS: readonly FaultModelDefinition[] = [
  ...(templateConfig.plugins.media ? mediaModes : []).map((mode, index) => {
    const base = mode.startsWith('workers-') ? workersImage : falImage
    return {
      ...base,
      key: `acceptance-fault-${mode}`,
      mode,
      sort: -2000 + index,
      params: { ...base.params },
      paramsSchema: { ...base.paramsSchema, 'x-acceptance-fault': { mode } },
    }
  }),
  ...(['chat-before-stream', 'chat-mid-stream'] as const).flatMap((mode, index) =>
    [deepseekToken, deepseekCall].map((base, pricingIndex) => ({
      ...base,
      supportsTools: false,
      key: `acceptance-fault-${mode}-${base.pricing.mode}`,
      mode,
      sort: -1990 + index * 2 + pricingIndex,
      params: {},
      paramsSchema: {
        'x-text': { tokensPerChar: 1, maxOutputTokens: 1024 },
        'x-acceptance-fault': { mode },
      },
    })),
  ),
]

/**
 * 媒体切换场景的主模型（D11）：专用 `acceptance-fault-*` 键、fal `fal-ai/flux/schnell`，故障只作用于首个尝试。
 * 原四个场景的 schema 只保留 prompt，对应的备用为只接受 1:1 的旧验收模型（acceptance-replicate/kie-image），
 * staging 已有同 key 行，保持不变。标准参数场景（std-*）改用完整 fal 模板，见 stdFailover。
 */
const failoverPrimarySchema = (mode: AcceptanceFaultMode) => ({
  type: 'object',
  properties: { prompt: falImage.paramsSchema.properties.prompt },
  required: ['prompt'],
  additionalProperties: false,
  'x-acceptance-fault': { mode },
})
const byKey = (key: string): FailoverModelDefinition => {
  const model = FAILOVER_MODELS.find((item) => item.key === key)
  if (!model) throw new Error(`Missing failover model ${key}`)
  return model
}
const mediaFailover = (
  scenario: string,
  mode: 'fal-rate-limited' | 'fal-failover-job-failed',
  fallbackKey: string,
  index: number,
): FaultModelDefinition => {
  const fallback = byKey(fallbackKey)
  return {
    key: `acceptance-fault-${scenario}`,
    kind: 'image',
    provider: falImage.provider,
    providerModelId: falImage.providerModelId,
    pricing: falImage.pricing,
    sort: -1980 + index,
    params: { prompt: falImage.params.prompt },
    paramsSchema: failoverPrimarySchema(mode),
    mode,
    scenario,
    fallbacks: [{ modelKey: fallback.key }],
    failover: {
      fallbackKey: fallback.key,
      fallbackProvider: fallback.provider,
      primaryFailure: mode === 'fal-rate-limited' ? 'rate_limited' : 'provider_error',
      outcome: 'succeeded',
    },
  }
}

/**
 * 标准参数切换场景（provider-compatible-media-params 5.1）：主模型为完整 fal FLUX schnell 模板加
 * `x-acceptance-fault`（fal-rate-limited，不调用 fal），用户以模板原生写法提交非默认取值，
 * 证明受理时按标准参数换算出备用的原生参数，或在备用无法表达时记 `param_unsupported` 跳过。
 */
const stdFailover = (
  scenario: string,
  fallbackKey: string,
  params: Record<string, unknown>,
  index: number,
  expected: Pick<
    NonNullable<FaultModelDefinition['failover']>,
    'outcome' | 'skipped' | 'candidateParams'
  >,
): FaultModelDefinition => {
  const fallback = byKey(fallbackKey)
  return {
    key: `acceptance-fault-${scenario}`,
    kind: 'image',
    provider: falImage.provider,
    providerModelId: falImage.providerModelId,
    pricing: falImage.pricing,
    sort: -1975 + index,
    params: { prompt: falImage.params.prompt, ...params },
    paramsSchema: {
      ...templateSchema('fal-flux-schnell'),
      'x-acceptance-fault': { mode: 'fal-rate-limited' },
    },
    mode: 'fal-rate-limited',
    scenario,
    fallbacks: [{ modelKey: fallback.key }],
    failover: {
      fallbackKey: fallback.key,
      fallbackProvider: fallback.provider,
      primaryFailure: 'rate_limited',
      ...expected,
    },
  }
}

/**
 * 切换场景（add-media-provider-fallback D11）。二级切换（fal → Replicate → kie）由集成测试覆盖，
 * staging 不注入第二级故障（使用者 2026-11-29）。
 */
export const FAILOVER_SCENARIOS: readonly FaultModelDefinition[] = [
  ...(templateConfig.plugins.media
    ? [
        mediaFailover(
          'fal-rate-limited-replicate',
          'fal-rate-limited',
          'acceptance-replicate-image',
          0,
        ),
        mediaFailover('fal-rate-limited-kie', 'fal-rate-limited', 'acceptance-kie-image', 1),
        mediaFailover(
          'fal-failover-job-failed-replicate',
          'fal-failover-job-failed',
          'acceptance-replicate-image',
          2,
        ),
        // 备用全部不可用：唯一备用（kie）在受理时被移出启用列表，主模型注入 429 → 失败全退。
        (() => {
          const model = mediaFailover(
            'fal-failover-unavailable-kie',
            'fal-rate-limited',
            'acceptance-kie-image',
            3,
          )
          return {
            ...model,
            failover: {
              ...(model.failover as NonNullable<FaultModelDefinition['failover']>),
              outcome: 'failed' as const,
              removeProvider: 'kie',
            },
          }
        })(),
        // fal `landscape_16_9` → 标准 16:9 → Replicate / kie 的 `aspect_ratio: "16:9"`。
        stdFailover(
          'std-aspect-replicate',
          'acceptance-std-replicate-image',
          { image_size: 'landscape_16_9' },
          0,
          { outcome: 'succeeded', candidateParams: { aspect_ratio: '16:9' } },
        ),
        stdFailover(
          'std-aspect-kie',
          'acceptance-std-kie-image',
          { image_size: 'landscape_16_9' },
          1,
          { outcome: 'succeeded', candidateParams: { aspect_ratio: '16:9' } },
        ),
        // 2 张：kie Nano Banana 固定出 1 张，计量不相等 → 受理时跳过；唯一备用被跳过，主模型限流后失败全退。
        stdFailover('std-param-unsupported', 'acceptance-std-kie-image', { num_images: 2 }, 2, {
          outcome: 'failed',
          skipped: {
            failureKind: 'rejected_input',
            code: 'param_unsupported',
            params: ['num_outputs'],
          },
        }),
      ]
    : []),
  {
    ...deepseekCall,
    // 备用链要求备用也支持工具调用时才校验；文本故障模型关闭工具，与原矩阵一致。
    supportsTools: false,
    key: 'acceptance-fault-chat-before-stream-failover',
    mode: 'chat-before-stream',
    scenario: 'chat-before-stream-failover',
    sort: -1970,
    params: {},
    paramsSchema: {
      'x-text': { tokensPerChar: 1, maxOutputTokens: 1024 },
      'x-acceptance-fault': { mode: 'chat-before-stream' },
    },
    fallbacks: [{ modelKey: 'acceptance-failover-text' }],
    failover: {
      fallbackKey: 'acceptance-failover-text',
      fallbackProvider: byKey('acceptance-failover-text').provider,
      primaryFailure: 'rate_limited',
      outcome: 'succeeded',
    },
  },
  {
    // agent：不注入故障，主模型指向未配置凭据的服务商，真实触发 unavailable 切换。
    ...byKey('acceptance-agent-unconfigured'),
    kind: 'text',
    params: {},
    mode: 'agent-unavailable',
    scenario: 'agent-unavailable',
    fallbacks: [{ modelKey: 'acceptance-failover-agent-text' }],
    failover: {
      fallbackKey: 'acceptance-failover-agent-text',
      fallbackProvider: byKey('acceptance-failover-agent-text').provider,
      primaryFailure: 'unavailable',
      outcome: 'succeeded',
    },
  },
]

export const ALL_FAULT_SCENARIOS: readonly FaultModelDefinition[] = [
  ...FAULT_MODELS,
  ...FAILOVER_SCENARIOS,
]

/** 场景需要的备用模型（先于主模型创建，结束时一并停用）。 */
export function failoverSupportModels(
  models: readonly FaultModelDefinition[],
): FailoverModelDefinition[] {
  const keys = new Set(models.flatMap((model) => (model.fallbacks ?? []).map((f) => f.modelKey)))
  return FAILOVER_MODELS.filter((model) => keys.has(model.key))
}

export function faultScenarioId(model: FaultModelDefinition): string {
  return model.scenario ?? `${model.mode}-${model.pricing.mode}`
}

/**
 * 可选的场景子集（逗号分隔的场景 ID，如 `chat-mid-stream-per_call`），用于修复后只重跑失败场景，
 * 避免为已通过场景重复付费。未知或重复 ID 直接拒绝，不静默退回全量矩阵。
 */
export function selectFaultModels(
  filter = process.env.STAGING_FAULT_SCENARIOS,
): readonly FaultModelDefinition[] {
  if (!filter?.trim()) return ALL_FAULT_SCENARIOS
  const ids = filter.split(',').map((id) => id.trim())
  const known = new Set(ALL_FAULT_SCENARIOS.map(faultScenarioId))
  if (ids.some((id) => !known.has(id)) || new Set(ids).size !== ids.length)
    throw new Error('Invalid STAGING_FAULT_SCENARIOS')
  return ALL_FAULT_SCENARIOS.filter((model) => ids.includes(faultScenarioId(model)))
}

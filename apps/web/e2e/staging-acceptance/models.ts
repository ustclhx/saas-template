import type { Page } from '@playwright/test'
import type { Pricing } from '@saas/ai'
import templateConfig from '../../../../template.config.ts'
import {
  DEFAULT_CHARGE_ON,
  PARAMS_SCHEMA_TEMPLATES,
} from '../../src/features/ai/admin-model-params.ts'
import { adminMessage } from '../fixtures.ts'
import { chooseOption } from '../select.ts'
import { passStepUpIfPrompted } from './accounts.ts'
import { evidence, expect, query, sqlLiteral, test } from './support.ts'

const prompt = 'A red square on a plain white background'
const promptProperty = { type: 'string', title: 'Prompt', minLength: 1, maxLength: 1000 }

export const workersImage = {
  key: 'acceptance-workers-image',
  kind: 'image',
  provider: 'workers-ai',
  providerModelId: '@cf/black-forest-labs/flux-1-schnell',
  pricing: { mode: 'per_call', credits: 1, chargeOn: 'success' },
  sort: -1000,
  params: { prompt, steps: 1 },
  paramsSchema: {
    type: 'object',
    properties: {
      prompt: promptProperty,
      steps: { type: 'integer', minimum: 1, maximum: 8, default: 1 },
    },
    required: ['prompt'],
    additionalProperties: false,
  },
} as const

export const falImage = {
  key: 'acceptance-fal-image',
  kind: 'image',
  provider: 'fal',
  providerModelId: 'fal-ai/flux/schnell',
  pricing: { mode: 'per_call', credits: 2, chargeOn: 'success' },
  sort: -999,
  // 平面参数表单使用枚举尺寸，服务商 ID 与其余输入取自已录制的夹具。
  params: {
    prompt,
    image_size: 'square',
    num_images: 1,
    num_inference_steps: 1,
    output_format: 'png',
    seed: 42,
    enable_safety_checker: true,
  },
  paramsSchema: {
    type: 'object',
    properties: {
      prompt: promptProperty,
      image_size: { type: 'string', enum: ['square'], default: 'square' },
      num_images: { type: 'integer', minimum: 1, maximum: 1, default: 1 },
      num_inference_steps: { type: 'integer', minimum: 1, maximum: 4, default: 1 },
      output_format: { type: 'string', enum: ['png'], default: 'png' },
      seed: { type: 'integer', minimum: 0, default: 42 },
      enable_safety_checker: { type: 'boolean', default: true },
    },
    required: ['prompt'],
    additionalProperties: false,
  },
} as const

export const falVideo = {
  key: 'acceptance-fal-video',
  kind: 'video',
  provider: 'fal',
  providerModelId: 'fal-ai/wan/v2.2-a14b/text-to-video/turbo',
  pricing: { mode: 'per_call', credits: 3, chargeOn: 'success' },
  sort: -998,
  params: { prompt, resolution: '480p', enable_prompt_expansion: false },
  paramsSchema: {
    type: 'object',
    properties: {
      prompt: promptProperty,
      resolution: { type: 'string', enum: ['480p'], default: '480p' },
      enable_prompt_expansion: { type: 'boolean', default: false },
    },
    required: ['prompt'],
    additionalProperties: false,
  },
} as const

// deepseek-flash 支持工具调用：https://api-docs.deepseek.com/guides/tool_calls/
export const deepseekToken = {
  key: 'acceptance-deepseek-token',
  kind: 'text',
  provider: 'deepseek',
  providerModelId: 'deepseek-flash',
  supportsTools: true,
  pricing: { mode: 'token', inputPer1k: 1, outputPer1k: 2, minCharge: 1 },
  sort: -997,
  paramsSchema: {},
} as const

export const deepseekCall = {
  key: 'acceptance-deepseek-call',
  kind: 'text',
  provider: 'deepseek',
  providerModelId: 'deepseek-flash',
  supportsTools: true,
  pricing: {
    mode: 'per_call',
    credits: 2,
    chargeOn: 'any_output',
    limits: { maxInputTokens: 4096, maxOutputTokens: 1024 },
  },
  sort: -996,
  paramsSchema: {},
} as const

/**
 * 服务商切换验收的备用模型与 agent 主模型（add-media-provider-fallback D11），由故障套件经后台 UI 创建/核对。
 * Replicate / kie 图片模型同时是 8.2 真实生成模型，长期启用；作为备用时用户按主模型计费。
 * 只有 agent 主模型在结束时停用（见 fault-models.ts isDisposableModel）。
 */
export interface FailoverModelDefinition extends AcceptanceModelDefinition {
  kind: 'text' | 'image'
  params: Record<string, unknown>
  fallbacks?: readonly { modelKey: string }[]
}

// Replicate FLUX schnell 输入：https://replicate.com/black-forest-labs/flux-schnell/api/schema（核对 2026-11-29）
export const replicateImage: FailoverModelDefinition = {
  key: 'acceptance-replicate-image',
  kind: 'image',
  provider: 'replicate',
  providerModelId: 'black-forest-labs/flux-schnell',
  pricing: { mode: 'per_call', credits: 2, chargeOn: 'success' },
  sort: -990,
  params: { prompt },
  paramsSchema: {
    type: 'object',
    properties: {
      prompt: promptProperty,
      num_outputs: { type: 'integer', minimum: 1, maximum: 1, default: 1 },
      aspect_ratio: { type: 'string', enum: ['1:1'], default: '1:1' },
      output_format: { type: 'string', enum: ['png'], default: 'png' },
      num_inference_steps: { type: 'integer', minimum: 1, maximum: 4, default: 1 },
    },
    required: ['prompt'],
    additionalProperties: false,
  },
}

// kie Nano Banana（Market 统一 createTask）：https://docs.kie.ai/market/google/nano-banana.md（核对 2026-11-29）；
// image_size 已废弃，按文档改用 aspect_ratio。
export const kieImage: FailoverModelDefinition = {
  key: 'acceptance-kie-image',
  kind: 'image',
  provider: 'kie',
  providerModelId: 'google/nano-banana',
  pricing: { mode: 'per_call', credits: 2, chargeOn: 'success' },
  sort: -989,
  params: { prompt },
  paramsSchema: {
    type: 'object',
    properties: {
      prompt: promptProperty,
      output_format: { type: 'string', enum: ['png'], default: 'png' },
      aspect_ratio: { type: 'string', enum: ['1:1'], default: '1:1' },
    },
    required: ['prompt'],
    additionalProperties: false,
  },
}

/**
 * 文本故障主模型固定为 deepseek，备用须是另一家已配置的服务商（备用链要求服务商互不相同）。
 * 默认 OpenRouter 上的 Mistral Small 3.2（staging 配有 OPENROUTER_API_KEY，direct 直连，使用者 2026-11-30）。
 * OpenAI / Google 模型会按出口地区返回 403 Terms Of Service，不作默认；可用环境变量换成其他已配置服务商与模型。
 */
export const failoverText: FailoverModelDefinition = {
  key: 'acceptance-failover-text',
  kind: 'text',
  provider: process.env.STAGING_FAILOVER_TEXT_PROVIDER || 'openrouter',
  providerModelId:
    process.env.STAGING_FAILOVER_TEXT_MODEL || 'mistralai/mistral-small-3.2-24b-instruct',
  pricing: { mode: 'token', inputPer1k: 1, outputPer1k: 2, minCharge: 1 },
  sort: -988,
  params: {},
  paramsSchema: {},
}

/**
 * agent 主模型：staging 的 AI_TEXT_EGRESS=direct 且未配置 OpenAI 直连端点，openai 文本模型构造即报
 * AI_PROVIDER_NOT_CONFIGURED（packages/ai/src/text/model.ts），真实触发 unavailable 切换；不写故障元数据。
 */
export const agentUnconfigured: FailoverModelDefinition = {
  key: 'acceptance-agent-unconfigured',
  kind: 'text',
  provider: 'openai',
  providerModelId: 'gpt-5-mini',
  supportsTools: true,
  pricing: { mode: 'token', inputPer1k: 1, outputPer1k: 2, minCharge: 1 },
  sort: -987,
  params: {},
  paramsSchema: {},
}

// deepseek-flash 支持工具调用：https://api-docs.deepseek.com/guides/tool_calls/
export const failoverAgentText: FailoverModelDefinition = {
  key: 'acceptance-failover-agent-text',
  kind: 'text',
  provider: 'deepseek',
  providerModelId: 'deepseek-flash',
  supportsTools: true,
  pricing: { mode: 'token', inputPer1k: 1, outputPer1k: 2, minCharge: 1 },
  sort: -986,
  params: {},
  paramsSchema: {},
}

/**
 * 8.2 真实生成（普通验收用户、非故障模型）：每个备用服务商各一张图一段视频，选最便宜且最短的配置。
 * 出处与价格（核对 2026-11-29）：
 * - Replicate FLUX schnell：$0.003/张，https://replicate.com/black-forest-labs/flux-schnell 、https://replicate.com/pricing
 * - Replicate Wan 2.2 T2V Fast（与 fal 视频同为 Wan 2.2 A14B 加速版）：480p $0.05/段，
 *   https://replicate.com/wan-video/wan-2.2-t2v-fast
 * - kie Nano Banana：https://docs.kie.ai/market/google/nano-banana.md （首批主备由使用者指定）
 * - kie Wan 2.2 A14B Turbo 文生视频（与 fal 主模型同为 Wan 2.2 加速版）：https://docs.kie.ai/market/wan/2-2-a14b-text-to-video-turbo.md
 *   （核对 2026-11-30）。必填 resolution / aspect_ratio / enable_prompt_expansion / acceleration，列出并给默认值；
 *   无时长字段，按次计量，可作为长期视频主模型的备用。原选 Seedance V1 Lite 在 kie 侧持续 Internal Error 500
 *   （2026-11-30 直接提交三次均失败），且其字符串时长无法与主模型计量对应，弃用。
 */
export const replicateVideo: AcceptanceModelDefinition & { params: Record<string, unknown> } = {
  key: 'acceptance-replicate-video',
  kind: 'video',
  provider: 'replicate',
  providerModelId: 'wan-video/wan-2.2-t2v-fast',
  pricing: { mode: 'per_call', credits: 3, chargeOn: 'success' },
  sort: -984,
  params: { prompt, resolution: '480p', num_frames: 81 },
  paramsSchema: {
    type: 'object',
    properties: {
      prompt: promptProperty,
      resolution: { type: 'string', enum: ['480p'], default: '480p' },
      num_frames: { type: 'integer', minimum: 81, maximum: 81, default: 81 },
    },
    required: ['prompt'],
    additionalProperties: false,
  },
}
export const kieVideo: AcceptanceModelDefinition & { params: Record<string, unknown> } = {
  key: 'acceptance-kie-wan-video',
  kind: 'video',
  provider: 'kie',
  providerModelId: 'wan/2-2-a14b-text-to-video-turbo',
  pricing: { mode: 'per_call', credits: 3, chargeOn: 'success' },
  sort: -982,
  params: { prompt, resolution: '480p' },
  paramsSchema: {
    type: 'object',
    properties: {
      prompt: promptProperty,
      resolution: { type: 'string', enum: ['480p'], default: '480p' },
      aspect_ratio: { type: 'string', enum: ['16:9'], default: '16:9' },
      enable_prompt_expansion: { type: 'boolean', default: false },
      acceleration: { type: 'string', enum: ['none'], default: 'none' },
    },
    required: ['prompt'],
    additionalProperties: false,
  },
}
/**
 * 旧版长期主备，已由下文 `acceptance-std-*` 取代（provider-compatible-media-params 5.1）：定义保留以记录
 * staging 上同 key 旧行的配置，不再列入任何套件，可由协调者在后台停用。
 * 长期保留的首批主备（协调者 2026-11-29）：fal 主模型 → [Replicate, kie]，不改 acceptance-fal-image/video。
 * 备用校验要求主模型每个字段都被备用 schema 接受，所以图片主模型只含 prompt；视频另含三方都接受的 resolution=480p，
 * 时长字段各家不同（Replicate 用帧数、kie 为字符串枚举），不列出、沿用各家默认。
 */
export const failoverImage: AcceptanceModelDefinition & { params: Record<string, unknown> } = {
  key: 'acceptance-failover-image',
  kind: 'image',
  provider: 'fal',
  providerModelId: falImage.providerModelId,
  pricing: { mode: 'per_call', credits: 2, chargeOn: 'success' },
  sort: -981,
  params: { prompt },
  paramsSchema: {
    type: 'object',
    properties: { prompt: promptProperty },
    required: ['prompt'],
    additionalProperties: false,
  },
  fallbacks: [{ modelKey: replicateImage.key }, { modelKey: kieImage.key }],
}
export const failoverVideo: AcceptanceModelDefinition & { params: Record<string, unknown> } = {
  key: 'acceptance-failover-video',
  kind: 'video',
  provider: 'fal',
  providerModelId: falVideo.providerModelId,
  pricing: { mode: 'per_call', credits: 3, chargeOn: 'success' },
  sort: -980,
  params: { prompt, resolution: '480p' },
  paramsSchema: {
    type: 'object',
    properties: {
      prompt: promptProperty,
      resolution: { type: 'string', enum: ['480p'], default: '480p' },
    },
    required: ['prompt'],
    additionalProperties: false,
  },
  fallbacks: [{ modelKey: replicateVideo.key }, { modelKey: kieVideo.key }],
}

/** 后台参考模板的 schema 副本（带 x-standard / fixedDuration），验收模型与模板保持一致。 */
export function templateSchema(id: string): Record<string, unknown> {
  const template = PARAMS_SCHEMA_TEMPLATES.find((item) => item.id === id)
  if (!template) throw new Error(`Missing params schema template ${id}`)
  return structuredClone(template.schema)
}

/**
 * 标准参数验收模型（provider-compatible-media-params 5.1）：主模型与备用都直接取后台参考模板，
 * 按标准参数换算画面比例、分辨率、时长与张数。使用新 key，staging 上旧的 `acceptance-failover-*`
 * （只含 prompt 的简化版）保留不动、不再使用，可由协调者在后台停用。价格与原验收模型同级。
 */
const imagePricing: Pricing = { mode: 'per_call', credits: 2, chargeOn: 'success' }
const videoPricing: Pricing = { mode: 'per_call', credits: 3, chargeOn: 'success' }
export const stdReplicateImage: FailoverModelDefinition = {
  key: 'acceptance-std-replicate-image',
  kind: 'image',
  provider: 'replicate',
  providerModelId: 'black-forest-labs/flux-schnell',
  pricing: imagePricing,
  sort: -979,
  params: { prompt },
  paramsSchema: templateSchema('replicate-flux-schnell'),
}
export const stdKieImage: FailoverModelDefinition = {
  key: 'acceptance-std-kie-image',
  kind: 'image',
  provider: 'kie',
  providerModelId: 'google/nano-banana',
  pricing: imagePricing,
  sort: -978,
  params: { prompt },
  paramsSchema: templateSchema('kie-nano-banana'),
}
export const stdReplicateVideo: AcceptanceModelDefinition & { params: Record<string, unknown> } = {
  key: 'acceptance-std-replicate-video',
  kind: 'video',
  provider: 'replicate',
  providerModelId: 'wan-video/wan-2.2-t2v-fast',
  pricing: videoPricing,
  sort: -977,
  params: { prompt, resolution: '480p' },
  paramsSchema: templateSchema('replicate-wan-2.2-fast'),
}
export const stdKieVideo: AcceptanceModelDefinition & { params: Record<string, unknown> } = {
  key: 'acceptance-std-kie-video',
  kind: 'video',
  provider: 'kie',
  providerModelId: 'wan/2-2-a14b-text-to-video-turbo',
  pricing: videoPricing,
  sort: -976,
  params: { prompt, resolution: '480p' },
  paramsSchema: templateSchema('kie-wan-2.2-turbo'),
}
/**
 * 长期主模型：fal FLUX schnell 完整模板 → [Replicate FLUX、kie Nano Banana]；
 * fal Wan turbo 模板（fixedDuration 5）→ [Replicate Wan fast（81 帧 = 5 秒）、kie Wan turbo（固定 5 秒）]。
 * 正常生成用 1:1 / 480p 16:9，三家都能表达，受理时冻结的候选为完整备用链。
 */
export const stdImage: AcceptanceModelDefinition & { params: Record<string, unknown> } = {
  key: 'acceptance-std-image',
  kind: 'image',
  provider: 'fal',
  providerModelId: 'fal-ai/flux/schnell',
  pricing: imagePricing,
  sort: -975,
  params: { prompt, image_size: 'square', num_images: 1 },
  paramsSchema: templateSchema('fal-flux-schnell'),
  fallbacks: [{ modelKey: stdReplicateImage.key }, { modelKey: stdKieImage.key }],
}
export const stdVideo: AcceptanceModelDefinition & { params: Record<string, unknown> } = {
  key: 'acceptance-std-video',
  kind: 'video',
  provider: 'fal',
  providerModelId: 'fal-ai/wan/v2.2-a14b/text-to-video/turbo',
  pricing: videoPricing,
  sort: -974,
  params: { prompt, resolution: '480p', aspect_ratio: '16:9' },
  paramsSchema: templateSchema('fal-wan-turbo'),
  fallbacks: [{ modelKey: stdReplicateVideo.key }, { modelKey: stdKieVideo.key }],
}

/**
 * 8.2 真实生成：四个备用服务商模型与两个标准参数长期主模型（5.1 起取代 acceptance-failover-*）；
 * 主模型的备用只准备、不单独生成（见 PROVIDER_MEDIA_SUPPORT_MODELS）。
 */
export const PROVIDER_MEDIA_MODELS = templateConfig.plugins.media
  ? [replicateImage, replicateVideo, kieImage, kieVideo, stdImage, stdVideo]
  : []
/** 只准备（核对或创建）、不单独生成的备用模型；按所选主模型的备用链取用，先于主模型准备。 */
export const PROVIDER_MEDIA_SUPPORT_MODELS = templateConfig.plugins.media
  ? [stdReplicateImage, stdKieImage, stdReplicateVideo, stdKieVideo]
  : []

export const FAILOVER_MODELS: readonly FailoverModelDefinition[] = [
  ...(templateConfig.plugins.media
    ? [replicateImage, kieImage, stdReplicateImage, stdKieImage]
    : []),
  failoverText,
  failoverAgentText,
  agentUnconfigured,
]

export const ACCEPTANCE_MODELS = [
  ...(templateConfig.plugins.media ? [workersImage, falImage, falVideo] : []),
  deepseekToken,
  deepseekCall,
]
type Model = (typeof ACCEPTANCE_MODELS)[number]
type ModelRow = Record<string, unknown> & { id: string; supports_tools: boolean }

async function readModel(model: Model) {
  return query<ModelRow>(`select id, key, kind, provider, provider_model_id, pricing,
    min_plan_features, params_schema, enabled, sort, supports_tools from ai_model
    where key = ${sqlLiteral(model.key)}`)
}

export async function verifyAcceptanceModel(model: Model) {
  const rows = await readModel(model)
  expect(rows, `Expected one configured acceptance model: ${model.key}`).toHaveLength(1)
  const row = rows[0] as ModelRow
  const { supports_tools: _supportsTools, ...configuration } = row
  expect(configuration).toEqual({
    id: expect.any(String),
    key: model.key,
    kind: model.kind,
    provider: model.provider,
    provider_model_id: model.providerModelId,
    pricing: model.pricing,
    min_plan_features: [],
    params_schema: model.paramsSchema,
    enabled: true,
    sort: model.sort,
  })
  return row
}

export interface AcceptanceModelDefinition {
  key: string
  kind: 'text' | 'image' | 'video'
  provider: string
  providerModelId: string
  pricing: Pricing
  supportsTools?: boolean
  sort: number
  paramsSchema: Record<string, unknown>
  tags?: readonly string[]
  /** 备用链；被引用的模型须已存在（下拉只列已登记模型）。 */
  fallbacks?: readonly { modelKey: string }[]
}

// 两类验收共用已有后台表单；故障场景要求 schema 字段存在，不允许跳过。
export async function createAcceptanceModel(
  page: Page,
  model: AcceptanceModelDefinition,
  requireSchema = false,
) {
  if (model.pricing.mode === 'per_unit')
    throw new Error('Acceptance model setup does not support per-unit pricing')
  // 新建模型单独一页；表单在 React 接管后才可用
  await page.goto('/admin/models/new')
  const form = page.getByRole('article', { name: 'New model', exact: true })
  await expect(form).toHaveAttribute('aria-busy', 'false')
  const schema = form.getByLabel('Parameters schema (JSON)', { exact: true })
  if (requireSchema && (await schema.count()) === 0)
    throw new Error('Fault model preparation requires the parameter schema editor')
  test.skip(
    model.kind !== 'text' && (await schema.count()) === 0,
    'Media model setup requires the admin Parameters schema (JSON) field; current UI cannot create a usable media model.',
  )
  const pricingMode = form.getByRole('combobox', { name: 'Pricing mode', exact: true })
  // 新表单默认文本按 token 计费；动态按次字段出现才能证明 React 已接管。
  // 每次只切换一个状态并等待渲染，避免同一轮反复改 Kind 后立即检查旧 DOM。
  await expect
    .poll(async () => {
      await chooseOption(pricingMode, { value: 'per_call' })
      return form.getByLabel('Credits per call', { exact: true }).isVisible()
    })
    .toBe(true)
  await chooseOption(
    form.getByRole('combobox', { name: adminMessage('admin_type'), exact: true }),
    {
      value: model.kind,
    },
  )
  // 文本模型的服务商是输入框，媒体模型是 @saas/ui Select（触发器为 button）
  await expect(form.locator('#new-provider')).toHaveJSProperty(
    'tagName',
    model.kind === 'text' ? 'INPUT' : 'BUTTON',
  )
  await chooseOption(pricingMode, { value: model.pricing.mode })
  await expect(
    form.getByLabel(model.pricing.mode === 'token' ? 'Input credits / 1k' : 'Credits per call', {
      exact: true,
    }),
  ).toBeVisible()
  await form.getByLabel('Key', { exact: true }).fill(model.key)
  const provider = form.locator('#new-provider')
  if (model.kind === 'text') await provider.fill(model.provider)
  else await chooseOption(provider, { value: model.provider })
  await form.getByLabel('Provider model ID', { exact: true }).fill(model.providerModelId)
  await form
    .getByLabel('Plan tags (comma separated)', { exact: true })
    .fill((model.tags ?? []).join(','))
  await form.getByLabel('Sort', { exact: true }).fill(String(model.sort))
  // 「已启用」是开关：未开时点一下
  const enabled = form.getByRole('switch', { name: adminMessage('admin_enabled'), exact: true })
  if ((await enabled.getAttribute('aria-checked')) !== 'true') await enabled.click()
  await expect(enabled).toHaveAttribute('aria-checked', 'true')
  if (model.supportsTools) {
    const supportsTools = form.getByRole('switch', { name: 'Supports tool calls' })
    await supportsTools.click()
    await expect(supportsTools).toHaveAttribute('aria-checked', 'true')
  }
  if (await schema.count()) await schema.fill(JSON.stringify(model.paramsSchema))
  for (const [index, fallback] of (model.fallbacks ?? []).entries()) {
    await form.getByRole('button', { name: 'Add fallback model', exact: true }).click()
    await chooseOption(form.locator(`[id="new-fallback-${index}"]`), { value: fallback.modelKey })
  }
  if (model.pricing.mode === 'token') {
    await form
      .getByLabel('Input credits / 1k', { exact: true })
      .fill(String(model.pricing.inputPer1k))
    await form
      .getByLabel('Output credits / 1k', { exact: true })
      .fill(String(model.pricing.outputPer1k))
    await form.getByLabel('Minimum charge', { exact: true }).fill(String(model.pricing.minCharge))
  } else {
    await form.getByLabel('Credits per call', { exact: true }).fill(String(model.pricing.credits))
    // 「默认」在页面上用占位值 DEFAULT_CHARGE_ON 表示（Radix 选项值不能为空字符串）
    await chooseOption(form.getByRole('combobox', { name: 'Charge on', exact: true }), {
      value: model.pricing.chargeOn ?? DEFAULT_CHARGE_ON,
    })
    await form.getByLabel('Multipliers (JSON, optional)', { exact: true }).fill('')
    await form
      .getByLabel('Max input tokens', { exact: true })
      .fill(
        model.pricing.limits?.maxInputTokens === undefined
          ? ''
          : String(model.pricing.limits.maxInputTokens),
      )
    await form
      .getByLabel('Max output tokens', { exact: true })
      .fill(
        model.pricing.limits?.maxOutputTokens === undefined
          ? ''
          : String(model.pricing.limits.maxOutputTokens),
      )
  }
  await form.getByRole('button', { name: 'Create model', exact: true }).click()
  // 新建模型属定价变更，会触发后台重新验证；通过后页面自动重试原请求，成功后回到模型列表。
  const list = page.getByRole('heading', { name: 'AI models', exact: true })
  await passStepUpIfPrompted(page, list)
  await expect(list).toBeVisible()
}

export async function ensureAcceptanceModels(
  page: Page,
  models: readonly Model[] = ACCEPTANCE_MODELS,
) {
  for (const model of models) {
    const existing = await readModel(model)
    if (existing.length === 0) {
      await createAcceptanceModel(page, model)
      await expect.poll(async () => (await readModel(model)).length).toBe(1)
    }
    const row = await verifyAcceptanceModel(model)
    if (existing.length === 0) {
      expect(row.supports_tools).toBe('supportsTools' in model && model.supportsTools)
    }
    const audit = await query<{ id: string }>(`select id from audit_log
      where action='ai.model_created' and target_id=${sqlLiteral(row.id)} order by id desc limit 1`)
    if (existing.length === 0) expect(audit).toHaveLength(1)
    await evidence(`model-${model.key}`, {
      modelId: row.id,
      modelKey: model.key,
      status: existing.length ? 'verified-existing' : 'created',
      pricing: model.pricing,
      auditIds: audit.map((item) => item.id),
      parameterSchemaStatus: model.paramsSchema ? 'configured' : 'not-required',
    })
  }
}

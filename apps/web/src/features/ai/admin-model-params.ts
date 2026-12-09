import {
  DEFAULT_MAX_OUTPUT_TOKENS,
  DEFAULT_TOKENS_PER_CHAR,
  parseMediaSchema,
  textModelConfigSchema,
} from '@saas/ai/client'
import { AppError } from '@saas/shared'

/**
 * 后台与保存接口共用校验；保留管理员输入的标题、描述等原始 schema 内容。
 * 英文 message 给 Admin MCP；后台页面按 publicDetails.reason（与 field）显示后台语言的文案。
 */
export function parseAdminParamsSchema(
  kind: 'text' | 'image' | 'video',
  json: string,
): Record<string, unknown> {
  let schema: unknown
  try {
    schema = JSON.parse(json)
  } catch {
    throw new AppError('PARAMS_SCHEMA_INVALID', 'Parameter schema must be valid JSON.', {
      publicDetails: { reason: 'invalid_json' },
    })
  }
  if (typeof schema !== 'object' || schema === null || Array.isArray(schema)) {
    throw new AppError('PARAMS_SCHEMA_INVALID', 'Parameter schema must be a JSON object.', {
      publicDetails: { reason: 'not_object' },
    })
  }
  const paramsSchema = schema as Record<string, unknown>
  if (kind === 'text') {
    if (Object.hasOwn(paramsSchema, 'x-text')) {
      const parsed = textModelConfigSchema.safeParse(paramsSchema['x-text'])
      if (!parsed.success) {
        const issue = parsed.error.issues[0]
        const field = ['x-text', ...(issue?.path ?? [])].join('.')
        throw new AppError(
          'PARAMS_SCHEMA_INVALID',
          `${field} is invalid: tokensPerChar must be positive, maxOutputTokens must be a positive integer, thinking must be boolean and continuation must be native or none; unknown x-text fields are not allowed.`,
          { publicDetails: { reason: 'text_config', field } },
        )
      }
    }
  } else {
    try {
      parseMediaSchema(paramsSchema)
    } catch (error) {
      if (!(error instanceof AppError)) throw error
      throw new AppError(
        'PARAMS_SCHEMA_INVALID',
        'Media parameter schema is invalid. Use the flat fields and supported validation rules in the reference templates.',
        { cause: error, publicDetails: { reason: 'media' } },
      )
    }
  }
  return paramsSchema
}

interface ParamsSchemaTemplate {
  id: string
  label: string
  kind: 'text' | 'image' | 'video'
  provider: string
  providerModelId: string
  /** 官方参数文档与核对日期；媒体模板同时写进 schema 的 description，插入后管理员可见 */
  source?: { url: string; checkedAt: string }
  schema: Record<string, unknown>
}

// 媒体模板的字段带 x-standard（provider-compatible-media-params D1、D5）：同一底层模型在不同服务商之间
// 互为备用时，按标准参数换算画面比例、分辨率、时长与张数。取值以官方文档为准，并与 staging 验收模型一致。
const CHECKED_AT = '2026-11-30'
const prompt = (maxLength?: number) => ({
  type: 'string',
  title: 'Prompt',
  minLength: 1,
  ...(maxLength === undefined ? {} : { maxLength }),
  'x-standard': { param: 'prompt' },
})
const seed = (extra: Record<string, unknown> = {}) => ({
  type: 'integer',
  title: 'Seed',
  ...extra,
  'x-standard': { param: 'seed' },
})
/** 原生取值即标准写法（如 `16:9`、`480p`）的枚举字段。 */
const standardEnum = (
  param: 'aspect_ratio' | 'resolution',
  title: string,
  values: string[],
  defaultValue: string,
) => ({ type: 'string', title, enum: values, default: defaultValue, 'x-standard': { param } })

function mediaTemplate(
  template: Omit<ParamsSchemaTemplate, 'schema' | 'source'> & {
    url: string
    properties: Record<string, unknown>
    media?: Record<string, unknown>
  },
): ParamsSchemaTemplate {
  const { url, properties, media, ...rest } = template
  return {
    ...rest,
    source: { url, checkedAt: CHECKED_AT },
    schema: {
      type: 'object',
      description: `Reference: ${url} (checked ${CHECKED_AT})`,
      properties,
      required: ['prompt'],
      additionalProperties: false,
      ...(media ? { 'x-media': media } : {}),
    },
  }
}

export const PARAMS_SCHEMA_TEMPLATES: ParamsSchemaTemplate[] = [
  {
    id: 'text-defaults',
    label: 'Text · x-text defaults',
    kind: 'text',
    provider: '*',
    providerModelId: '*',
    schema: {
      'x-text': {
        tokensPerChar: DEFAULT_TOKENS_PER_CHAR,
        maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
        continuation: 'none',
      },
    },
  },
  // 官方输入 schema 只有 prompt 与 steps（additionalProperties: false），没有 seed。
  mediaTemplate({
    id: 'workers-ai-flux-schnell',
    label: 'Workers AI · FLUX schnell',
    kind: 'image',
    provider: 'workers-ai',
    providerModelId: '@cf/black-forest-labs/flux-1-schnell',
    url: 'https://developers.cloudflare.com/workers-ai/models/flux-1-schnell/',
    properties: {
      prompt: prompt(2048),
      steps: { type: 'integer', title: 'Steps', minimum: 1, maximum: 8, default: 4 },
    },
  }),
  // square_hd（1024²）与 square（512²）同为 1:1，对照表只能有一个：取规格示例中的 square，模板不列 square_hd。
  mediaTemplate({
    id: 'fal-flux-schnell',
    label: 'fal · FLUX schnell',
    kind: 'image',
    provider: 'fal',
    providerModelId: 'fal-ai/flux/schnell',
    url: 'https://fal.ai/models/fal-ai/flux/schnell/api',
    properties: {
      prompt: prompt(),
      image_size: {
        type: 'string',
        title: 'Image size',
        enum: ['square', 'portrait_4_3', 'portrait_16_9', 'landscape_4_3', 'landscape_16_9'],
        default: 'landscape_4_3',
        'x-standard': {
          param: 'aspect_ratio',
          values: {
            square: '1:1',
            portrait_4_3: '3:4',
            portrait_16_9: '9:16',
            landscape_4_3: '4:3',
            landscape_16_9: '16:9',
          },
        },
      },
      num_images: {
        type: 'integer',
        title: 'Images',
        minimum: 1,
        maximum: 4,
        default: 1,
        'x-standard': { param: 'num_outputs' },
      },
      seed: seed(),
    },
  }),
  mediaTemplate({
    id: 'replicate-flux-schnell',
    label: 'Replicate · FLUX schnell',
    kind: 'image',
    provider: 'replicate',
    providerModelId: 'black-forest-labs/flux-schnell',
    url: 'https://replicate.com/black-forest-labs/flux-schnell/api/schema',
    properties: {
      prompt: prompt(),
      aspect_ratio: standardEnum(
        'aspect_ratio',
        'Aspect ratio',
        ['1:1', '16:9', '21:9', '3:2', '2:3', '4:5', '5:4', '3:4', '4:3', '9:16', '9:21'],
        '1:1',
      ),
      num_outputs: {
        type: 'integer',
        title: 'Images',
        minimum: 1,
        maximum: 4,
        default: 1,
        'x-standard': { param: 'num_outputs' },
      },
      seed: seed(),
      output_format: {
        type: 'string',
        title: 'Output format',
        enum: ['webp', 'jpg', 'png'],
        default: 'webp',
      },
      num_inference_steps: {
        type: 'integer',
        title: 'Steps',
        minimum: 1,
        maximum: 4,
        default: 4,
      },
    },
    media: { unitsParam: 'num_outputs' },
  }),
  // 官方 aspect_ratio 另有 auto（由模型决定），不是标准比例，模板不列；文档要求显式传比例，给默认 1:1。
  mediaTemplate({
    id: 'kie-nano-banana',
    label: 'kie · Nano Banana',
    kind: 'image',
    provider: 'kie',
    providerModelId: 'google/nano-banana',
    url: 'https://docs.kie.ai/market/google/nano-banana.md',
    properties: {
      prompt: prompt(20000),
      aspect_ratio: standardEnum(
        'aspect_ratio',
        'Aspect ratio',
        ['1:1', '9:16', '16:9', '3:4', '4:3', '3:2', '2:3', '5:4', '4:5', '21:9'],
        '1:1',
      ),
      output_format: {
        type: 'string',
        title: 'Output format',
        enum: ['png', 'jpeg'],
        default: 'png',
      },
    },
  }),
  // turbo 没有帧数与帧率字段，按 Wan 2.2 A14B 默认 81 帧 / 16fps（非 turbo 文档
  // https://fal.ai/models/fal-ai/wan/v2.2-a14b/text-to-video/api ）约 5 秒，声明 fixedDuration 供备用计量比较。
  mediaTemplate({
    id: 'fal-wan-turbo',
    label: 'fal · Wan v2.2 turbo',
    kind: 'video',
    provider: 'fal',
    providerModelId: 'fal-ai/wan/v2.2-a14b/text-to-video/turbo',
    url: 'https://fal.ai/models/fal-ai/wan/v2.2-a14b/text-to-video/turbo/api',
    properties: {
      prompt: prompt(),
      resolution: standardEnum('resolution', 'Resolution', ['480p', '580p', '720p'], '720p'),
      aspect_ratio: standardEnum('aspect_ratio', 'Aspect ratio', ['16:9', '9:16', '1:1'], '16:9'),
      enable_prompt_expansion: { type: 'boolean', title: 'Expand prompt', default: false },
      seed: seed(),
    },
    media: { fixedDuration: 5 },
  }),
  // 帧数 = 秒 × 16 + 1（帧率保持默认 16，不列出，否则帧数与秒数的换算不成立）；81–121 帧即 5–7.5 秒。
  // 不把 num_frames 设为 unitsParam：按秒计费时 unitsLimit 会变成帧数；备用计量按标准时长换算。
  mediaTemplate({
    id: 'replicate-wan-2.2-fast',
    label: 'Replicate · Wan 2.2 T2V fast',
    kind: 'video',
    provider: 'replicate',
    providerModelId: 'wan-video/wan-2.2-t2v-fast',
    url: 'https://replicate.com/wan-video/wan-2.2-t2v-fast/api/schema',
    properties: {
      prompt: prompt(),
      resolution: standardEnum('resolution', 'Resolution', ['480p', '720p'], '480p'),
      aspect_ratio: standardEnum('aspect_ratio', 'Aspect ratio', ['16:9', '9:16'], '16:9'),
      num_frames: {
        type: 'integer',
        title: 'Frames',
        minimum: 81,
        maximum: 121,
        default: 81,
        'x-standard': { param: 'duration', scale: 16, offset: 1, round: 'nearest' },
      },
      seed: seed(),
    },
  }),
  // 文档 schema 只把 prompt 列为必填；staging 验收模型（e2e/staging-acceptance/models.ts，2026-11-30）
  // 按必填处理 resolution / aspect_ratio / enable_prompt_expansion / acceleration，模板全部给默认值。没有时长字段。
  // fixedDuration 5：2026-11-30 实测产出 5.0 秒（150 帧 / 30fps）；官方文档未写输出时长
  // （https://docs.kie.ai/market/wan/2-2-a14b-text-to-video-turbo.md 、https://kie.ai/wan-2-2 ）。
  mediaTemplate({
    id: 'kie-wan-2.2-turbo',
    label: 'kie · Wan 2.2 A14B turbo',
    kind: 'video',
    provider: 'kie',
    providerModelId: 'wan/2-2-a14b-text-to-video-turbo',
    url: 'https://docs.kie.ai/market/wan/2-2-a14b-text-to-video-turbo.md',
    properties: {
      prompt: prompt(5000),
      resolution: standardEnum('resolution', 'Resolution', ['480p', '720p'], '720p'),
      aspect_ratio: standardEnum('aspect_ratio', 'Aspect ratio', ['16:9', '9:16'], '16:9'),
      enable_prompt_expansion: { type: 'boolean', title: 'Expand prompt', default: false },
      acceleration: {
        type: 'string',
        title: 'Acceleration',
        enum: ['none', 'regular'],
        default: 'none',
      },
      seed: seed({ minimum: 0, maximum: 2147483647 }),
    },
    media: { fixedDuration: 5 },
  }),
]

/** 后台模型表单「计费时机」的「默认」选项值：Radix Select 的选项值不能是空字符串，
 *  页面读写时换回 ''；验收脚本按值选择时也用它 */
export const DEFAULT_CHARGE_ON = '__default__'
/** 计费时机与计费单位的可选值；已存数据不在其中时触发器显示占位文字，而不是空白 */
export const CHARGE_ON_VALUES = ['any_output', 'success'] as const
export const PRICING_UNITS = ['image', 'second'] as const

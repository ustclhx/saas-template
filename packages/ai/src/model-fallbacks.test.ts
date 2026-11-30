import type { AiModel } from '@saas/db'
import { DEFAULT_FREE_FEATURES, type Entitlements, UPGRADE_REQUIRED } from '@saas/entitlements'
import { AppError } from '@saas/shared'
import { describe, expect, it } from 'vitest'
import type { ModelFallback } from './failover/fallbacks.ts'
import { mediaFallbackReport } from './media/fallback-report.ts'
import { parseMediaSchema } from './media/params.ts'
import { mapFallbackMediaParams } from './media/standard.ts'
import {
  assertModelFallbacks,
  type FallbackModelRef,
  listAvailableModels,
  MODEL_FALLBACK_INVALID,
  MODEL_UNAVAILABLE,
  type ModelStore,
  mapFallbackParams,
  parseModelFallbacks,
  requireAvailableModel,
  resolveModelCandidates,
} from './models.ts'

// specs/ai-model-registry「备用模型配置」「备用模型不影响用户可见性与价格」

function mediaSchema(
  properties: Record<string, Record<string, unknown>>,
  required: string[] = ['prompt'],
): Record<string, unknown> {
  return {
    type: 'object',
    properties: { prompt: { type: 'string', maxLength: 2000 }, ...properties },
    required,
  }
}

const seedreamFal: FallbackModelRef = {
  key: 'seedream-fal',
  kind: 'image',
  provider: 'fal',
  supportsTools: false,
  paramsSchema: mediaSchema({
    aspect_ratio: { type: 'string', enum: ['1:1', '16:9', '9:16'] },
    num_images: { type: 'integer', minimum: 1, maximum: 4 },
  }),
}

const seedreamReplicate: FallbackModelRef = {
  key: 'seedream-replicate',
  kind: 'image',
  provider: 'replicate',
  supportsTools: false,
  paramsSchema: mediaSchema({
    aspect_ratio: { type: 'string', enum: ['1:1', '16:9', '9:16', '4:3'] },
    num_images: { type: 'integer', minimum: 1, maximum: 4 },
  }),
}

function models(...refs: FallbackModelRef[]) {
  return new Map(refs.map((ref) => [ref.key, ref]))
}

function expectFallbackError(run: () => unknown, message: RegExp, field?: string) {
  try {
    run()
  } catch (error) {
    expect(error).toBeInstanceOf(AppError)
    expect((error as AppError).code).toBe(MODEL_FALLBACK_INVALID)
    expect((error as AppError).status).toBe(400)
    expect((error as AppError).message).toMatch(message)
    if (field) expect((error as AppError).publicDetails).toMatchObject({ field })
    return
  }
  throw new Error('expected MODEL_FALLBACK_INVALID')
}

describe('备用模型配置校验', () => {
  it('配置跨服务商备用：参数完全兼容时通过，并保留顺序', () => {
    const kie: FallbackModelRef = { ...seedreamReplicate, key: 'seedream-kie', provider: 'kie' }
    const fallbacks = parseModelFallbacks([
      { modelKey: 'seedream-replicate' },
      { modelKey: 'seedream-kie', paramMap: {} },
    ])
    expect(fallbacks).toEqual([{ modelKey: 'seedream-replicate' }, { modelKey: 'seedream-kie' }])
    expect(() =>
      assertModelFallbacks(seedreamFal, fallbacks, models(seedreamReplicate, kie)),
    ).not.toThrow()
  })

  it('旧配置的部分取值不可表达：主模型允许 21:9 而备用不允许时只提示，不拒绝', () => {
    const primary = {
      ...seedreamFal,
      paramsSchema: mediaSchema({
        aspect_ratio: { type: 'string', enum: ['1:1', '21:9'] },
        num_images: { type: 'integer', minimum: 1, maximum: 4 },
      }),
    }
    const [report] = assertModelFallbacks(
      primary,
      [{ modelKey: 'seedream-replicate' }],
      models(seedreamReplicate),
    )
    expect(report?.errors).toEqual([])
    expect(report?.unsupportedValues).toEqual([
      expect.objectContaining({ param: 'aspect_ratio', values: ['21:9'] }),
    ])
  })

  it('参数改名：image_size → size 映射后校验通过；缺映射时拒绝', () => {
    const primary = {
      ...seedreamFal,
      paramsSchema: mediaSchema({ image_size: { type: 'string', enum: ['square', 'portrait'] } }),
    }
    const fallback = {
      ...seedreamReplicate,
      paramsSchema: mediaSchema({ size: { type: 'string', enum: ['square', 'portrait', 'wide'] } }),
    }
    expect(() =>
      assertModelFallbacks(
        primary,
        parseModelFallbacks([{ modelKey: fallback.key, paramMap: { image_size: 'size' } }]),
        models(fallback),
      ),
    ).not.toThrow()
    // 缺映射时 image_size 是主模型专属字段：不传给备用，报告列出
    const [report] = assertModelFallbacks(primary, [{ modelKey: fallback.key }], models(fallback))
    expect(report?.droppedFields).toEqual(['image_size'])
    expect(report?.errors).toEqual([])
    expect(
      mapFallbackParams({ image_size: 'square', prompt: 'x' }, { image_size: 'size' }),
    ).toEqual({ size: 'square', prompt: 'x' })
  })

  it('文本备用缺少工具能力时拒绝', () => {
    const primary: FallbackModelRef = {
      key: 'gpt',
      kind: 'text',
      provider: 'openai',
      supportsTools: true,
      paramsSchema: null,
    }
    const noTools = { ...primary, key: 'deepseek', provider: 'deepseek', supportsTools: false }
    expectFallbackError(
      () => assertModelFallbacks(primary, [{ modelKey: 'deepseek' }], models(noTools)),
      /does not support tool calls/,
      'supportsTools',
    )
    const withTools = { ...noTools, supportsTools: true }
    expect(() =>
      assertModelFallbacks(primary, [{ modelKey: 'deepseek' }], models(withTools)),
    ).not.toThrow()
    // 主模型不需要工具时，备用不要求工具能力
    expect(() =>
      assertModelFallbacks(
        { ...primary, supportsTools: false },
        [{ modelKey: 'deepseek' }],
        models(noTools),
      ),
    ).not.toThrow()
  })

  it('备用链不成环：自身或同服务商的模型被拒绝', () => {
    expectFallbackError(
      () => assertModelFallbacks(seedreamFal, [{ modelKey: seedreamFal.key }], models(seedreamFal)),
      /own fallback/,
    )
    const sameProvider = { ...seedreamReplicate, key: 'seedream-fal-2', provider: 'fal' }
    expectFallbackError(
      () =>
        assertModelFallbacks(seedreamFal, [{ modelKey: sameProvider.key }], models(sameProvider)),
      /different provider/,
    )
    // 两个备用彼此也必须不同服务商
    const another = { ...seedreamReplicate, key: 'seedream-replicate-2' }
    expectFallbackError(
      () =>
        assertModelFallbacks(
          seedreamFal,
          [{ modelKey: seedreamReplicate.key }, { modelKey: another.key }],
          models(seedreamReplicate, another),
        ),
      /different provider/,
    )
  })

  it('数量、存在性与类型', () => {
    expectFallbackError(
      () => parseModelFallbacks([{ modelKey: 'a' }, { modelKey: 'b' }, { modelKey: 'c' }]),
      /At most 2/,
    )
    expectFallbackError(() => parseModelFallbacks([{ key: 'a' }]), /modelKey/)
    expectFallbackError(
      () => assertModelFallbacks(seedreamFal, [{ modelKey: 'missing' }], models()),
      /does not exist/,
    )
    const video = { ...seedreamReplicate, kind: 'video' as const }
    expectFallbackError(
      () => assertModelFallbacks(seedreamFal, [{ modelKey: video.key }], models(video)),
      /must be a image model/,
    )
    expect(parseModelFallbacks(undefined)).toEqual([])
  })

  it('改名透传字段的范围、类型与长度不覆盖时只提示；备用必填字段无来源时拒绝', () => {
    const narrow = {
      ...seedreamReplicate,
      paramsSchema: {
        type: 'object',
        properties: {
          prompt: { type: 'string', maxLength: 500 },
          aspect_ratio: { type: 'number' },
          num_images: { type: 'integer', minimum: 1, maximum: 2 },
        },
        required: ['prompt'],
      },
    }
    const [report] = assertModelFallbacks(seedreamFal, [{ modelKey: narrow.key }], models(narrow))
    expect(report?.errors).toEqual([])
    expect(report?.unsupportedValues).toEqual([
      expect.objectContaining({ param: 'prompt', reason: expect.stringMatching(/maxLength/) }),
      expect.objectContaining({ param: 'aspect_ratio', reason: expect.stringMatching(/type/) }),
      expect.objectContaining({ param: 'num_images', standard: 'num_outputs' }),
    ])
    const requiresSeed = {
      ...seedreamReplicate,
      paramsSchema: mediaSchema(
        {
          aspect_ratio: { type: 'string', enum: ['1:1', '16:9', '9:16'] },
          num_images: { type: 'integer', minimum: 1, maximum: 4 },
          seed: { type: 'integer' },
        },
        ['prompt', 'seed'],
      ),
    }
    expectFallbackError(
      () =>
        assertModelFallbacks(seedreamFal, [{ modelKey: requiresSeed.key }], models(requiresSeed)),
      /requires seed/,
      'seed',
    )
  })

  it('paramMap 只能引用主模型字段，且映射目标不能重复；文本模型不接受 paramMap', () => {
    expectFallbackError(
      () =>
        assertModelFallbacks(
          seedreamFal,
          [{ modelKey: seedreamReplicate.key, paramMap: { unknown: 'x' } }],
          models(seedreamReplicate),
        ),
      /unknown.*not a parameter/,
    )
    expectFallbackError(
      () =>
        assertModelFallbacks(
          seedreamFal,
          [{ modelKey: seedreamReplicate.key, paramMap: { aspect_ratio: 'prompt' } }],
          models(seedreamReplicate),
        ),
      /maps to prompt/,
    )
    const text: FallbackModelRef = {
      key: 'a',
      kind: 'text',
      provider: 'openai',
      supportsTools: false,
      paramsSchema: null,
    }
    expectFallbackError(
      () =>
        assertModelFallbacks(
          text,
          [{ modelKey: 'b', paramMap: { x: 'y' } }],
          models({ ...text, key: 'b', provider: 'deepseek' }),
        ),
      /only supported for media/,
    )
  })
})

// ---------------------------------------------------------------------------

function row(overrides: Partial<AiModel> & Pick<AiModel, 'id' | 'key'>): AiModel {
  return {
    kind: 'image',
    displayName: null,
    provider: 'fal',
    providerModelId: overrides.key,
    pricing: { mode: 'per_unit', unit: 'image', perUnit: 10 },
    minPlanFeatures: [],
    paramsSchema: null,
    enabled: true,
    supportsTools: false,
    fallbacks: [],
    sort: 0,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...overrides,
  }
}

function memoryStore(rows: AiModel[]): ModelStore {
  return {
    async listEnabled() {
      return rows.filter((r) => r.enabled)
    },
    async findEnabled(id) {
      return rows.find((r) => r.id === id && r.enabled)
    },
    async findByKeys(keys) {
      return rows.filter((r) => keys.includes(r.key))
    },
  }
}

const plan = (models: string[]): Entitlements => ({
  key: 'basic',
  sort: 1,
  features: { ...DEFAULT_FREE_FEATURES, models },
})

describe('备用模型不影响用户可见性与价格', () => {
  const fallbacks: ModelFallback[] = [
    { modelKey: 'backup-disabled', paramMap: { image_size: 'size' } },
    { modelKey: 'backup-hidden' },
  ]
  const rows = [
    row({ id: 'p', key: 'primary', fallbacks, minPlanFeatures: ['basic'] }),
    row({
      id: 'd',
      key: 'backup-disabled',
      provider: 'replicate',
      enabled: false,
      pricing: { mode: 'per_unit', unit: 'image', perUnit: 99 },
    }),
    row({ id: 'h', key: 'backup-hidden', provider: 'kie', minPlanFeatures: ['pro-only'] }),
  ]
  const ctx = { store: memoryStore(rows) }
  const entitlements = plan(['basic'])

  it('备用模型对用户隐藏：停用或不在套餐中的备用不出现在模型选择器', async () => {
    const listed = await listAvailableModels(ctx, entitlements, { kind: 'image' })
    expect(listed.map((model) => model.key)).toEqual(['primary'])
    // 读取主模型带出有序备用链
    expect(listed[0]?.fallbacks).toEqual(fallbacks)
  })

  it('权益判断只看主模型：直接请求备用模型被拒绝', async () => {
    await expect(requireAvailableModel(ctx, entitlements, 'd')).rejects.toMatchObject({
      code: MODEL_UNAVAILABLE,
    })
    await expect(requireAvailableModel(ctx, entitlements, 'h')).rejects.toMatchObject({
      code: UPGRADE_REQUIRED,
    })
  })

  it('主模型切换时仍可使用停用 / 不可见的备用，计费仍取主模型定价', async () => {
    const primary = await requireAvailableModel(ctx, entitlements, 'p')
    expect(primary.pricing).toEqual({ mode: 'per_unit', unit: 'image', perUnit: 10 })
    const candidates = await resolveModelCandidates(ctx, primary)
    expect(candidates.map((model) => [model.key, model.provider])).toEqual([
      ['primary', 'fal'],
      ['backup-disabled', 'replicate'],
      ['backup-hidden', 'kie'],
    ])
    expect(candidates[1]?.paramMap).toEqual({ image_size: 'size' })
    expect(candidates[0]?.pricing).toBe(primary.pricing)
  })

  it('已删除或类型不符的备用被跳过；无备用时只返回主模型', async () => {
    const store = memoryStore([
      row({
        id: 'p',
        key: 'primary',
        fallbacks: [{ modelKey: 'gone' }, { modelKey: 'text-model' }],
      }),
      row({ id: 't', key: 'text-model', kind: 'text', provider: 'openai' }),
    ])
    const primary = await requireAvailableModel({ store }, plan(['*']), 'p')
    expect((await resolveModelCandidates({ store }, primary)).map(({ key }) => key)).toEqual([
      'primary',
    ])
    const lone = { ...primary, fallbacks: [] }
    expect(await resolveModelCandidates({ store }, lone)).toEqual([lone])
  })

  it('agent（requiresTools）跳过保存后被关掉工具标记的备用，顺序不变', async () => {
    const store = memoryStore([
      row({
        id: 'p',
        key: 'agent-primary',
        kind: 'text',
        provider: 'openai',
        supportsTools: true,
        fallbacks: [{ modelKey: 'no-tools' }, { modelKey: 'with-tools' }],
      }),
      row({ id: 'n', key: 'no-tools', kind: 'text', provider: 'anthropic', supportsTools: false }),
      row({ id: 'w', key: 'with-tools', kind: 'text', provider: 'google', supportsTools: true }),
    ])
    const primary = await requireAvailableModel({ store }, plan(['*']), 'p', {
      requiresTools: true,
    })
    const keys = async (options?: { requiresTools?: boolean }) =>
      (await resolveModelCandidates({ store }, primary, options)).map(({ key }) => key)
    expect(await keys({ requiresTools: true })).toEqual(['agent-primary', 'with-tools'])
    // 对话不要求工具：两个备用都保留
    expect(await keys()).toEqual(['agent-primary', 'no-tools', 'with-tools'])
  })
})

describe('计量字段', () => {
  it('备用按自身默认计量生成：默认值等于主模型计量时通过，否则拒绝', () => {
    const primary: FallbackModelRef = {
      ...seedreamFal,
      key: 'single-image-fal',
      paramsSchema: mediaSchema({ aspect_ratio: { type: 'string', enum: ['1:1'] } }),
    }
    // 备用的 num_images 没有默认值：不传时生成 1 张，与主模型一致
    expect(() =>
      assertModelFallbacks(
        primary,
        [{ modelKey: seedreamReplicate.key }],
        models(seedreamReplicate),
      ),
    ).not.toThrow()
    const twoByDefault = {
      ...seedreamReplicate,
      paramsSchema: mediaSchema({
        aspect_ratio: { type: 'string', enum: ['1:1'] },
        num_images: { type: 'integer', minimum: 1, maximum: 4, default: 2 },
      }),
    }
    expectFallbackError(
      () => assertModelFallbacks(primary, [{ modelKey: twoByDefault.key }], models(twoByDefault)),
      /images cannot be matched/,
      'num_outputs',
    )
  })

  it('未标注的计量字段按标准单位对应：改名不同的计量字段也能匹配', () => {
    const fallback = {
      ...seedreamReplicate,
      paramsSchema: {
        ...mediaSchema({
          aspect_ratio: { type: 'string', enum: ['1:1', '16:9', '9:16'] },
          count: { type: 'integer', minimum: 1, maximum: 4 },
        }),
        'x-media': { unitsParam: 'count' },
      },
    }
    const [report] = assertModelFallbacks(
      seedreamFal,
      [{ modelKey: fallback.key }],
      models(fallback),
    )
    expect(report?.errors).toEqual([])
    expect(report?.converted).toEqual([
      { param: 'num_images', target: 'count', standard: 'num_outputs' },
    ])
  })

  it('备用没有计量字段（固定 1 张）：主模型 1–4 张时部分对应只提示，至少 2 张时拒绝', () => {
    const fallback = {
      ...seedreamReplicate,
      paramsSchema: mediaSchema({
        aspect_ratio: { type: 'string', enum: ['1:1', '16:9', '9:16'] },
      }),
    }
    const [report] = assertModelFallbacks(
      seedreamFal,
      [{ modelKey: fallback.key }],
      models(fallback),
    )
    expect(report?.errors).toEqual([])
    expect(report?.unsupportedValues).toContainEqual({
      param: 'num_images',
      standard: 'num_outputs',
      values: [2, 3, 4],
    })
    const atLeastTwo = {
      ...seedreamFal,
      paramsSchema: mediaSchema({ num_images: { type: 'integer', minimum: 2, maximum: 4 } }),
    }
    expectFallbackError(
      () => assertModelFallbacks(atLeastTwo, [{ modelKey: fallback.key }], models(fallback)),
      /num_images.*images cannot be matched.*2, 3, 4/,
      'num_images',
    )
  })
})

// provider-compatible-media-params：按标准参数判断的兼容性报告
describe('标准参数兼容性报告', () => {
  const prompt = { type: 'string', 'x-standard': { param: 'prompt' } }
  const falFlux: FallbackModelRef = {
    key: 'flux-schnell-fal',
    kind: 'image',
    provider: 'fal',
    supportsTools: false,
    paramsSchema: {
      type: 'object',
      properties: {
        prompt,
        image_size: {
          type: 'string',
          enum: ['square', 'landscape_16_9', 'portrait_16_9', 'square_hd'],
          default: 'square',
          'x-standard': {
            param: 'aspect_ratio',
            values: { square: '1:1', landscape_16_9: '16:9', portrait_16_9: '9:16' },
          },
        },
        num_images: {
          type: 'integer',
          minimum: 1,
          maximum: 4,
          default: 1,
          'x-standard': { param: 'num_outputs' },
        },
        enable_safety_checker: { type: 'boolean', default: true },
      },
      required: ['prompt'],
    },
  }
  const replicateFlux: FallbackModelRef = {
    key: 'flux-schnell-replicate',
    kind: 'image',
    provider: 'replicate',
    supportsTools: false,
    paramsSchema: {
      type: 'object',
      properties: {
        prompt,
        aspect_ratio: {
          type: 'string',
          enum: ['1:1', '16:9', '9:16', '21:9'],
          'x-standard': { param: 'aspect_ratio' },
        },
        num_outputs: {
          type: 'integer',
          minimum: 1,
          maximum: 4,
          'x-standard': { param: 'num_outputs' },
        },
        go_fast: { type: 'boolean', default: true },
      },
      required: ['prompt'],
    },
  }

  it('不同写法的同类参数：fal image_size 与 Replicate aspect_ratio 按标准画面比例换算', () => {
    const [report] = assertModelFallbacks(
      falFlux,
      [{ modelKey: replicateFlux.key }],
      models(replicateFlux),
    )
    expect(report?.errors).toEqual([])
    expect(report?.converted).toEqual([
      { param: 'prompt', target: 'prompt', standard: 'prompt' },
      { param: 'image_size', target: 'aspect_ratio', standard: 'aspect_ratio' },
      { param: 'num_images', target: 'num_outputs', standard: 'num_outputs' },
    ])
    // square_hd 没有标准写法：选用时跳过该备用；安全检查是 fal 专属字段，不传给备用
    expect(report?.unsupportedValues).toEqual([
      { param: 'image_size', standard: 'aspect_ratio', values: ['square_hd'] },
    ])
    expect(report?.droppedFields).toEqual(['enable_safety_checker'])
    // 标准对应优先于 paramMap
    const [mapped] = assertModelFallbacks(
      falFlux,
      [{ modelKey: replicateFlux.key, paramMap: { image_size: 'go_fast' } }],
      models(replicateFlux),
    )
    expect(mapped?.converted).toEqual(report?.converted)

    const primary = parseMediaSchema(falFlux.paramsSchema)
    const fallback = parseMediaSchema(replicateFlux.paramsSchema)
    expect(
      mapFallbackMediaParams(
        primary,
        fallback,
        {
          prompt: 'a cat',
          image_size: 'landscape_16_9',
          num_images: 2,
          enable_safety_checker: false,
        },
        undefined,
        'image',
      ),
    ).toEqual({ ok: true, params: { prompt: 'a cat', aspect_ratio: '16:9', num_outputs: 2 } })
    expect(
      mapFallbackMediaParams(
        primary,
        fallback,
        { prompt: 'a cat', image_size: 'square_hd' },
        undefined,
        'image',
      ),
    ).toEqual({ ok: false, unsupported: ['aspect_ratio'] })
  })

  it('部分取值不可表达：主模型允许 21:9 而备用只支持三种比例时保存成功并列出 21:9', () => {
    const [report] = assertModelFallbacks(
      { ...replicateFlux, key: 'flux-replicate-primary', provider: 'replicate' },
      [{ modelKey: 'flux-fal-backup' }],
      models({
        ...falFlux,
        key: 'flux-fal-backup',
        paramsSchema: {
          ...(falFlux.paramsSchema as Record<string, unknown>),
          properties: {
            ...(falFlux.paramsSchema as { properties: Record<string, unknown> }).properties,
            image_size: {
              type: 'string',
              enum: ['square', 'landscape_16_9', 'portrait_16_9'],
              'x-standard': {
                param: 'aspect_ratio',
                values: { square: '1:1', landscape_16_9: '16:9', portrait_16_9: '9:16' },
              },
            },
          },
        },
      }),
    )
    expect(report?.errors).toEqual([])
    expect(report?.unsupportedValues).toEqual([
      { param: 'aspect_ratio', standard: 'aspect_ratio', values: ['21:9'] },
    ])
    expect(report?.droppedFields).toEqual(['go_fast'])
  })

  const video = (key: string, provider: string, properties: Record<string, unknown>, extra = {}) =>
    ({
      key,
      kind: 'video',
      provider,
      supportsTools: false,
      paramsSchema: {
        type: 'object',
        properties: { prompt, ...properties },
        required: ['prompt'],
        ...extra,
      },
    }) satisfies FallbackModelRef
  const kieSeconds = video('wan-kie', 'kie', {
    duration: {
      type: 'string',
      enum: ['5', '10'],
      default: '5',
      'x-standard': { param: 'duration' },
    },
  })

  it('计量无法对应：主模型可选 5 / 10 秒，备用固定 3 秒时拒绝并指出时长', () => {
    const fixed = video('wan-fal-fixed', 'fal', {}, { 'x-media': { fixedDuration: 3 } })
    expectFallbackError(
      () => assertModelFallbacks(kieSeconds, [{ modelKey: fixed.key }], models(fixed)),
      /duration.*seconds cannot be matched.*5, 10/,
      'duration',
    )
    // 备用完全没有时长字段（固定 1 秒口径）同样拒绝
    const none = video('wan-fal-none', 'fal', {})
    expectFallbackError(
      () => assertModelFallbacks(kieSeconds, [{ modelKey: none.key }], models(none)),
      /seconds cannot be matched/,
      'duration',
    )
  })

  it('计量部分对应：主模型可选 5 / 10 秒，备用固定 5 秒时保存成功并列出 10 秒', () => {
    const fixed = video('wan-fal-five', 'fal', {}, { 'x-media': { fixedDuration: 5 } })
    const [report] = assertModelFallbacks(kieSeconds, [{ modelKey: fixed.key }], models(fixed))
    expect(report?.errors).toEqual([])
    expect(report?.unsupportedValues).toEqual([
      { param: 'duration', standard: 'duration', values: [10] },
    ])
  })

  it('固定时长的主模型：备用帧数字段按标准时长换算，可表达 5 秒即通过', () => {
    const primary = video('wan-fal', 'fal', {}, { 'x-media': { fixedDuration: 5 } })
    const frames = video('wan-replicate', 'replicate', {
      num_frames: {
        type: 'integer',
        minimum: 17,
        maximum: 161,
        default: 81,
        'x-standard': { param: 'duration', scale: 16, offset: 1 },
      },
    })
    const [report] = assertModelFallbacks(
      { ...primary, pricing: { mode: 'per_call', credits: 10 } },
      [{ modelKey: frames.key }],
      models(frames),
    )
    expect(report?.errors).toEqual([])
    expect(
      mapFallbackMediaParams(
        parseMediaSchema(primary.paramsSchema),
        parseMediaSchema(frames.paramsSchema),
        { prompt: 'waves' },
        undefined,
        'video',
      ),
    ).toEqual({ ok: true, params: { prompt: 'waves', num_frames: 81 } })
    // 备用表达不了固定时长时拒绝
    const short = video('wan-short', 'replicate', {
      num_frames: {
        type: 'integer',
        minimum: 17,
        maximum: 49,
        'x-standard': { param: 'duration', scale: 16, offset: 1 },
      },
    })
    expectFallbackError(
      () => assertModelFallbacks(primary, [{ modelKey: short.key }], models(short)),
      /cannot generate exactly 5 seconds/,
      'x-media.fixedDuration',
    )
    // 按秒计费需要真实的时长字段
    expectFallbackError(
      () =>
        assertModelFallbacks(
          { ...primary, pricing: { mode: 'per_unit', unit: 'second', perUnit: 2 } },
          [{ modelKey: frames.key }],
          models(frames),
        ),
      /per-second pricing/,
      'x-media.fixedDuration',
    )
  })

  it('参数不兼容：备用必填 acceleration 既无标准对应也无默认值时拒绝；有默认值时通过', () => {
    const required = {
      ...replicateFlux,
      paramsSchema: {
        ...(replicateFlux.paramsSchema as Record<string, unknown>),
        properties: {
          ...(replicateFlux.paramsSchema as { properties: Record<string, unknown> }).properties,
          acceleration: { type: 'string', enum: ['none', 'regular'] },
        },
        required: ['prompt', 'acceleration'],
      },
    }
    expectFallbackError(
      () => assertModelFallbacks(falFlux, [{ modelKey: required.key }], models(required)),
      /acceleration/,
      'acceleration',
    )
    const withDefault = {
      ...required,
      paramsSchema: {
        ...required.paramsSchema,
        properties: {
          ...required.paramsSchema.properties,
          acceleration: { type: 'string', enum: ['none', 'regular'], default: 'none' },
        },
      },
    }
    expect(() =>
      assertModelFallbacks(falFlux, [{ modelKey: withDefault.key }], models(withDefault)),
    ).not.toThrow()
  })

  it('提示词无法传递时拒绝', () => {
    const noPrompt = {
      ...replicateFlux,
      paramsSchema: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: [],
      },
    }
    expectFallbackError(
      () => assertModelFallbacks(seedreamFal, [{ modelKey: noPrompt.key }], models(noPrompt)),
      /prompt.*no prompt parameter/,
      'prompt',
    )
    // 改名后可传递
    const report = mediaFallbackReport(
      { kind: 'image', schema: parseMediaSchema(mediaSchema({})) },
      parseMediaSchema(noPrompt.paramsSchema),
      { prompt: 'text' },
    )
    expect(report.errors).toEqual([])
  })
})

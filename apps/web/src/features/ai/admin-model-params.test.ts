import {
  createMediaParamsValidator,
  mapFallbackMediaParams,
  mediaFallbackReport,
  parseMediaSchema,
  standardFieldOf,
  standardUnits,
} from '@saas/ai/client'
import { AppError } from '@saas/shared'
import { describe, expect, it } from 'vitest'
import recorded from '../../../../../packages/ai/src/media/fixtures/fal.recorded.json'
import { PARAMS_SCHEMA_TEMPLATES, parseAdminParamsSchema } from './admin-model-params.ts'

describe('parseAdminParamsSchema', () => {
  it.each(['{', '', 'null', '[]', '1', '"schema"'])('rejects invalid JSON objects: %s', (json) => {
    expect(() => parseAdminParamsSchema('text', json)).toThrow(AppError)
  })

  it.each([
    {},
    { type: 'object', properties: { nested: { type: 'object' } } },
    { type: 'object', properties: { prompt: { type: 'string', pattern: '[' } } },
    { type: 'object', properties: {}, required: ['prompt'] },
  ])('rejects unsupported media schemas: %j', (schema) => {
    expect(() => parseAdminParamsSchema('image', JSON.stringify(schema))).toThrow(
      'Media parameter schema is invalid',
    )
  })

  it.each([
    { tokensPerChar: 0 },
    { tokensPerChar: -1 },
    { tokensPerChar: '1' },
    { maxOutputTokens: 0 },
    { maxOutputTokens: 1.5 },
    { thinking: 'true' },
    { thinking: null },
    { continuation: 'prompt' },
    { continuation: true },
    { thinking: true, unknown: true },
    null,
  ])('rejects invalid text configuration: %j', (config) => {
    expect(() => parseAdminParamsSchema('text', JSON.stringify({ 'x-text': config }))).toThrow(
      'x-text',
    )
  })

  it('allows text defaults and preserves schema metadata', () => {
    expect(parseAdminParamsSchema('text', '{}')).toEqual({})
    const schema = {
      title: 'Text model',
      'x-text': {
        tokensPerChar: 1.5,
        maxOutputTokens: 2048,
        thinking: true,
        continuation: 'native',
      },
    }
    expect(parseAdminParamsSchema('text', JSON.stringify(schema))).toEqual(schema)
  })

  it('preserves media schema content without inserting omitted fields', () => {
    const schema = { type: 'object', title: 'Test', properties: { prompt: { type: 'string' } } }
    expect(parseAdminParamsSchema('image', JSON.stringify(schema))).toEqual(schema)
  })
})

describe('parameter schema templates', () => {
  it.each(PARAMS_SCHEMA_TEMPLATES)('$id is accepted by the shared parser', ({ kind, schema }) => {
    expect(parseAdminParamsSchema(kind, JSON.stringify(schema))).toEqual(schema)
    if (kind !== 'text') {
      const validator = createMediaParamsValidator(parseMediaSchema(schema), kind)
      expect(validator.safeParse({ prompt: 'A red square' }).success).toBe(true)
    }
  })

  it('text defaults leave thinking capability to the Provider adapter', () => {
    const template = PARAMS_SCHEMA_TEMPLATES.find((item) => item.id === 'text-defaults')
    expect(template?.schema['x-text']).not.toHaveProperty('thinking')
  })

  it('Wan turbo accepts the recorded request and rejects unsupported duration', () => {
    const template = PARAMS_SCHEMA_TEMPLATES.find((item) => item.id === 'fal-wan-turbo')
    if (!template) throw new Error('Wan turbo template missing')
    const validator = createMediaParamsValidator(parseMediaSchema(template.schema), 'video')
    const params = recorded.metadata.videoInput
    expect(template.providerModelId).toBe(recorded.metadata.videoModel)
    // 模板为 aspect_ratio 补了与 fal 默认相同的 16:9，供标准参数换算使用
    expect(validator.parse(params)).toEqual({ ...params, aspect_ratio: '16:9' })
    expect(validator.safeParse({ ...params, resolution: '1080p' }).success).toBe(false)
    expect(validator.safeParse({ ...params, duration: 5 }).success).toBe(false)
  })
})

// provider-compatible-media-params 4.1：同一底层模型的 fal 主模型与 Replicate / kie 备用经标准参数互通。
describe('reference template fallbacks', () => {
  const schemaOf = (id: string) => {
    const template = PARAMS_SCHEMA_TEMPLATES.find((item) => item.id === id)
    if (!template) throw new Error(`Template ${id} missing`)
    return { template, schema: parseMediaSchema(template.schema) }
  }
  /** 主模型参数切到备用：换算、备用 schema 校验并补默认值、按标准单位与主模型相等。 */
  function switchTo(
    primaryId: string,
    backupId: string,
    params: Record<string, unknown>,
    { checkUnits = true } = {},
  ) {
    const primary = schemaOf(primaryId)
    const backup = schemaOf(backupId)
    const kind = primary.template.kind as 'image' | 'video'
    const submitted = createMediaParamsValidator(primary.schema, kind).parse(params)
    const mapped = mapFallbackMediaParams(primary.schema, backup.schema, submitted, undefined, kind)
    if (!mapped.ok) return mapped
    const native = createMediaParamsValidator(backup.schema, kind).parse(mapped.params)
    // 受理时计量须相等（D4），否则跳过该备用
    if (checkUnits)
      expect(standardUnits(backup.schema, kind, native)).toBe(
        standardUnits(primary.schema, kind, submitted),
      )
    return { ok: true as const, params: native }
  }

  // 2.x：参考模板之间的保存时兼容性报告。kie Nano Banana 固定 1 张：主模型 2–4 张只作提示。
  const reportOf = (primaryId: string, backupId: string) => {
    const primary = schemaOf(primaryId)
    return mediaFallbackReport(
      {
        kind: primary.template.kind as 'image' | 'video',
        schema: primary.schema,
        pricing: { mode: 'per_call', credits: 1 },
      },
      schemaOf(backupId).schema,
      undefined,
    )
  }
  it.each([
    ['fal-flux-schnell', 'replicate-flux-schnell', []],
    ['fal-flux-schnell', 'kie-nano-banana', [2, 3, 4]],
    ['fal-wan-turbo', 'replicate-wan-2.2-fast', []],
  ])('compatibility report %s → %s has no hard errors', (primaryId, backupId, unmatched) => {
    const report = reportOf(primaryId, backupId)
    expect(report.errors).toEqual([])
    expect(report.converted.map(({ standard }) => standard)).toContain('prompt')
    const units = report.unsupportedValues.find(({ standard }) => standard === 'num_outputs')
    expect(units?.values ?? []).toEqual(unmatched)
  })

  it('fal Wan turbo → kie Wan turbo: kie documents no output duration, so 5 s cannot be matched', () => {
    // kie 文档与模型页均未写明输出秒数（2026-11-30 核对 https://docs.kie.ai/market/wan/2-2-a14b-text-to-video-turbo.md 、
    // https://kie.ai/wan-2-2 ），模板不声明 fixedDuration，按 1 秒计量，与主模型固定 5 秒不相等。
    expect(reportOf('fal-wan-turbo', 'kie-wan-2.2-turbo').errors).toEqual([
      expect.objectContaining({ field: 'x-media.fixedDuration' }),
    ])
  })

  it('every media template declares its prompt and carries a dated official source', () => {
    for (const template of PARAMS_SCHEMA_TEMPLATES.filter(({ kind }) => kind !== 'text')) {
      expect(standardFieldOf(parseMediaSchema(template.schema), 'prompt')).toBe('prompt')
      expect(template.source?.url).toMatch(/^https:\/\//)
      expect(template.schema.description).toContain(template.source?.checkedAt)
    }
  })

  it.each([
    ['replicate-flux-schnell', { square: '1:1', landscape_16_9: '16:9', portrait_4_3: '3:4' }],
    ['kie-nano-banana', { square: '1:1', landscape_16_9: '16:9', portrait_4_3: '3:4' }],
  ])('fal FLUX schnell → %s converts every image size', (backupId, expected) => {
    const sizes = schemaOf('fal-flux-schnell').schema.properties.image_size?.enum ?? []
    expect(sizes.length).toBeGreaterThan(0)
    for (const image_size of sizes) {
      const result = switchTo('fal-flux-schnell', backupId, { prompt: 'p', image_size })
      expect(result).toMatchObject({ ok: true })
      const ratio = expected[image_size as keyof typeof expected]
      if (ratio && result.ok) expect(result.params.aspect_ratio).toBe(ratio)
    }
    expect(
      switchTo('fal-flux-schnell', 'replicate-flux-schnell', { prompt: 'p', num_images: 3 }),
    ).toMatchObject({ ok: true, params: { num_outputs: 3 } })
  })

  it('fal Wan turbo → Replicate Wan fast: fixed 5 s becomes 81 frames; 580p and 1:1 skip it', () => {
    expect(switchTo('fal-wan-turbo', 'replicate-wan-2.2-fast', { prompt: 'p' })).toEqual({
      ok: true,
      params: { prompt: 'p', resolution: '720p', aspect_ratio: '16:9', num_frames: 81 },
    })
    expect(
      switchTo('fal-wan-turbo', 'replicate-wan-2.2-fast', { prompt: 'p', resolution: '580p' }),
    ).toEqual({ ok: false, unsupported: ['resolution'] })
    expect(
      switchTo('fal-wan-turbo', 'replicate-wan-2.2-fast', { prompt: 'p', aspect_ratio: '1:1' }),
    ).toEqual({ ok: false, unsupported: ['aspect_ratio'] })
  })

  it('fal Wan turbo → kie Wan turbo keeps resolution, ratio and prompt expansion defaults', () => {
    expect(
      switchTo(
        'fal-wan-turbo',
        'kie-wan-2.2-turbo',
        {
          prompt: 'p',
          resolution: '480p',
          aspect_ratio: '9:16',
          seed: 7,
        },
        // kie 未写明输出秒数（见上方报告用例），受理时按计量不相等跳过；这里只验证换算
        { checkUnits: false },
      ),
    ).toEqual({
      ok: true,
      params: {
        prompt: 'p',
        resolution: '480p',
        aspect_ratio: '9:16',
        seed: 7,
        enable_prompt_expansion: false,
        acceleration: 'none',
      },
    })
  })
})

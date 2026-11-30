import { describe, expect, it } from 'vitest'
import { ACCEPTANCE_FAULT_INVALID } from '../fault.ts'
import { createMediaParamsValidator, parseMediaSchema } from './params.ts'

const schema = {
  type: 'object',
  properties: { prompt: { type: 'string', minLength: 1 } },
  required: ['prompt'],
  additionalProperties: false,
  'x-acceptance-fault': { mode: 'fal-callback-lost' },
}

describe('acceptance fault media schema', () => {
  it('接受合法顶层元数据但不将其作为表单字段或 Provider 参数', () => {
    const parsed = parseMediaSchema(schema)
    expect(Object.keys(parsed.properties)).toEqual(['prompt'])
    expect(createMediaParamsValidator(parsed, 'image').parse({ prompt: 'test' })).toEqual({
      prompt: 'test',
    })
  })

  it('未知模式和额外故障控制配置在解析 schema 时拒绝', () => {
    for (const fault of [null, { mode: 'unknown' }, { mode: 'fal-timeout', deadline: 1 }])
      expect(() => parseMediaSchema({ ...schema, 'x-acceptance-fault': fault })).toThrow(
        expect.objectContaining({ code: ACCEPTANCE_FAULT_INVALID }),
      )
  })

  it('请求不能伪造模式、快照、延迟或 deadline', () => {
    const validator = createMediaParamsValidator(parseMediaSchema(schema), 'image')
    for (const field of ['x-acceptance-fault', 'acceptanceFault', 'mode', 'delay', 'deadline'])
      expect(validator.safeParse({ prompt: 'test', [field]: 'fal-timeout' }).success).toBe(false)
  })
})

describe('x-standard 与 fixedDuration 声明', () => {
  const base = (properties: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    type: 'object',
    properties: { prompt: { type: 'string' }, ...properties },
    required: ['prompt'],
    ...extra,
  })
  const rejects = (schema: Record<string, unknown>, field: string, reason: RegExp) => {
    try {
      parseMediaSchema(schema)
    } catch (error) {
      expect(error).toMatchObject({ code: 'MEDIA_SCHEMA_INVALID', details: { field } })
      expect((error as { details: { reason: string } }).details.reason).toMatch(reason)
      return
    }
    throw new Error('schema was accepted')
  }
  const ratio = (mapping: Record<string, unknown>, field: Record<string, unknown> = {}) => ({
    type: 'string',
    enum: ['square', 'landscape_16_9'],
    'x-standard': { param: 'aspect_ratio', ...mapping },
    ...field,
  })

  it('拒绝无效声明并指出字段与原因', () => {
    rejects(base({ size: ratio({ param: 'ratio' }) }), 'size', /unknown standard parameter/)
    rejects(base({ size: ratio({ extra: 1 }) }), 'size', /unknown x-standard key/)
    rejects(base({ size: { type: 'string', 'x-standard': 'aspect_ratio' } }), 'size', /object/)
    rejects(
      base({ a: ratio({}), b: { type: 'string', 'x-standard': { param: 'aspect_ratio' } } }),
      'b',
      /already declared by a/,
    )
    rejects(
      base({ size: ratio({ values: { square_hd: '1:1' } }) }),
      'size',
      /not in the field enum/,
    )
    rejects(base({ size: ratio({ values: { square: '1x1' } }) }), 'size', /invalid aspect_ratio/)
    rejects(
      base({ size: ratio({ values: { square: '1:1', landscape_16_9: '1:1' } }) }),
      'size',
      /both map to/,
    )
    rejects(base({ size: ratio({ values: {} }) }), 'size', /non-empty/)
    rejects(
      base({
        size: { type: 'string', 'x-standard': { param: 'aspect_ratio', values: { a: '1:1' } } },
      }),
      'size',
      /enum or boolean/,
    )
    rejects(base({ size: ratio({ scale: 2 }) }), 'size', /numeric parameters|cannot be combined/)
    rejects(
      base({ frames: { type: 'string', 'x-standard': { param: 'duration', scale: 16 } } }),
      'frames',
      /numeric-string enum/,
    )
    rejects(
      base({ frames: { type: 'integer', 'x-standard': { param: 'duration', scale: 0 } } }),
      'frames',
      /scale/,
    )
    rejects(
      base({ frames: { type: 'integer', 'x-standard': { param: 'duration', round: 'up' } } }),
      'frames',
      /round/,
    )
    rejects(
      base({
        frames: {
          type: 'integer',
          enum: [81],
          'x-standard': { param: 'duration', values: { 81: 5 }, scale: 16 },
        },
      }),
      'frames',
      /cannot be combined/,
    )
    rejects(
      base({
        n: {
          type: 'integer',
          enum: [1, 2],
          'x-standard': { param: 'num_outputs', values: { 1: 1.5 } },
        },
      }),
      'n',
      /invalid num_outputs/,
    )
    rejects(
      base({ ref: { type: 'string', 'x-standard': { param: 'image' } } }),
      'ref',
      /file field/,
    )
    rejects(
      base({ steps: { type: 'integer', 'x-standard': { param: 'prompt' } } }),
      'steps',
      /string field/,
    )
    rejects(
      base({ seconds: { type: 'number' } }, { 'x-media': { fixedDuration: 0 } }),
      'x-media.fixedDuration',
      /positive/,
    )
    rejects(
      base(
        { seconds: { type: 'number', 'x-standard': { param: 'duration' } } },
        { 'x-media': { fixedDuration: 5 } },
      ),
      'x-media.fixedDuration',
      /duration field seconds/,
    )
    expect(() => parseMediaSchema(base({}, { 'x-media': { fixedDuration: 5, other: 1 } }))).toThrow(
      expect.objectContaining({ code: 'MEDIA_SCHEMA_INVALID' }),
    )
  })

  it('合法声明被接受，校验器剔除 x-standard 且不接受它作为请求参数', () => {
    const parsed = parseMediaSchema(
      base(
        {
          size: ratio({ values: { square: '1:1', landscape_16_9: '16:9' } }),
          duration: { type: 'string', enum: ['5', '10'], 'x-standard': { param: 'duration' } },
        },
        { 'x-media': { unitsParam: 'duration' } },
      ),
    )
    expect(parsed.properties.size?.['x-standard']).toEqual({
      param: 'aspect_ratio',
      values: { square: '1:1', landscape_16_9: '16:9' },
    })
    const validator = createMediaParamsValidator(parsed, 'video')
    expect(validator.parse({ prompt: 'p', size: 'square', duration: '10' })).toEqual({
      prompt: 'p',
      size: 'square',
      duration: '10',
    })
    expect(validator.safeParse({ prompt: 'p', 'x-standard': 'aspect_ratio' }).success).toBe(false)
    expect(parseMediaSchema(base({}, { 'x-media': { fixedDuration: 5 } }))['x-media']).toEqual({
      fixedDuration: 5,
    })
  })

  it('未标注的模型不受影响：解析结果、校验与计量与之前一致', () => {
    const plain = {
      type: 'object',
      properties: {
        prompt: { type: 'string', minLength: 1 },
        image_size: { type: 'string', enum: ['square', 'landscape_4_3'], default: 'square' },
        num_images: { type: 'integer', minimum: 1, maximum: 4 },
      },
      required: ['prompt'],
      additionalProperties: false,
    }
    const parsed = parseMediaSchema(plain)
    expect(parsed).toEqual({ ...plain, required: ['prompt'] })
    expect(parsed.properties.prompt).toBe(plain.properties.prompt)
    const validator = createMediaParamsValidator(parsed, 'image')
    expect(validator.parse({ prompt: 'p', num_images: 2 })).toEqual({
      prompt: 'p',
      image_size: 'square',
      num_images: 2,
    })
    expect(validator.safeParse({ prompt: 'p', num_images: 0 }).success).toBe(false)
  })
})

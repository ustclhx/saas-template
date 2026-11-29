import { AppError } from '@saas/shared'
import { describe, expect, it } from 'vitest'
import { mediaFaultPolicy, readMediaFault } from './fault.ts'
import { readMediaTaskInput, validateMediaParams } from './input.ts'

const fileId = '019bb460-a610-7000-8000-000000000001'
const schema = {
  type: 'object',
  required: ['prompt', 'resolution', 'source'],
  properties: {
    prompt: { type: 'string', minLength: 1 },
    resolution: { type: 'string', enum: ['720p', '1080p'] },
    seconds: { type: 'number', minimum: 1, maximum: 10 },
    steps: { type: 'integer', minimum: 1, maximum: 50 },
    enhance: { type: 'boolean', default: false },
    source: { type: 'string', format: 'file' },
  },
  'x-media': { unitsParam: 'seconds' },
}
const params = { prompt: 'hello', resolution: '720p', source: fileId, seconds: 5, steps: 3 }

describe('media request snapshot', () => {
  it('故障快照必须具有固定版本、授权与时间策略，不能降级或从当前模型重读', () => {
    const task = {
      modelKey: 'acceptance-fault-timeout',
      kind: 'image' as const,
      provider: 'fal',
      input: {
        params: { prompt: 'fixture' },
        providerModelId: 'fal-ai/flux/schnell',
        unitsLimit: 1,
        fileParams: [],
        storageBytes: 1000,
        acceptanceFault: mediaFaultPolicy('fal-timeout'),
      },
    }
    expect(readMediaTaskInput(task).acceptanceFault).toEqual(mediaFaultPolicy('fal-timeout'))
    expect(readMediaFault(task)).toEqual(mediaFaultPolicy('fal-timeout'))
    for (const patch of [
      { mode: 'unknown' },
      { policyVersion: 2 },
      { authorizedAdmin: false },
      { deadlineMs: 1 },
      { initialWaitMs: 0 },
      { barrierMs: 1 },
      { extra: true },
    ]) {
      expect(() =>
        readMediaTaskInput({
          input: { ...task.input, acceptanceFault: { ...task.input.acceptanceFault, ...patch } },
        }),
      ).toThrow(AppError)
    }
    expect(() =>
      readMediaFault({ ...task, input: { ...task.input, acceptanceFault: undefined } }),
    ).toThrow(AppError)
    expect(() => readMediaFault({ ...task, provider: 'workers-ai' })).toThrow(AppError)
    expect(() => readMediaFault({ ...task, modelKey: 'normal-model' })).toThrow(AppError)
  })
  it('uses the model schema for enum, range, integer and file reference validation', () => {
    expect(validateMediaParams(schema, params, 'video')).toEqual({
      params: { ...params, enhance: false },
      fileParams: ['source'],
      unitsLimit: 5,
    })
    for (const invalid of [
      { resolution: '4k' },
      { seconds: 11 },
      { steps: 2.5 },
      { source: 'https://untrusted.example/input.png' },
      { extra: true },
    ])
      expect(() => validateMediaParams(schema, { ...params, ...invalid }, 'video')).toThrow(
        'Invalid media model parameters',
      )
  })

  it('rejects unsupported schema configuration and corrupted persisted snapshots', () => {
    expect(() => validateMediaParams({ ...schema, if: {} }, params, 'video')).toThrow(AppError)
    expect(() =>
      readMediaTaskInput({
        input: {
          params: {},
          providerModelId: 'fal-ai/model',
          unitsLimit: 1,
          fileParams: [],
          storageBytes: -1,
        },
      }),
    ).toThrow('Invalid media task snapshot')
  })

  it('freezes positive requested units including defaults, and rejects zero-cost unit requests', () => {
    const image = {
      type: 'object',
      properties: { num_images: { type: 'integer', default: 2, minimum: 1 } },
    }
    expect(validateMediaParams(image, {}, 'image').unitsLimit).toBe(2)
    expect(() => validateMediaParams(image, { num_images: 0 }, 'image')).toThrow(AppError)
  })
})

describe('字符串枚举计量字段', () => {
  // kie Seedance / Kling 等把时长定义为字符串枚举 "5"/"10"（add-media-provider-fallback 8.2 发现）
  const stringDuration = {
    type: 'object',
    required: ['prompt'],
    properties: {
      prompt: { type: 'string' },
      duration: { type: 'string', enum: ['5', '10'], default: '5' },
    },
  }

  it('默认 duration 计量接受纯数字字符串，并补默认值', () => {
    const result = validateMediaParams(stringDuration, { prompt: 'x' }, 'video')
    expect(result.params).toEqual({ prompt: 'x', duration: '5' })
    expect(result.unitsLimit).toBe(5)
    expect(
      validateMediaParams(stringDuration, { prompt: 'x', duration: '10' }, 'video').unitsLimit,
    ).toBe(10)
  })

  it('显式 unitsParam 可指向纯数字字符串枚举，非数字枚举仍拒绝', () => {
    const explicit = { ...stringDuration, 'x-media': { unitsParam: 'duration' } }
    expect(validateMediaParams(explicit, { prompt: 'x' }, 'video').unitsLimit).toBe(5)
    const named = {
      ...explicit,
      properties: { ...explicit.properties, duration: { type: 'string', enum: ['short', 'long'] } },
    }
    expect(() => validateMediaParams(named, { prompt: 'x', duration: 'short' }, 'video')).toThrow()
  })

  it('自由字符串的计量值不是数字时拒绝', () => {
    const free = {
      type: 'object',
      required: ['prompt'],
      properties: { prompt: { type: 'string' }, duration: { type: 'string' } },
    }
    expect(() => validateMediaParams(free, { prompt: 'x', duration: 'abc' }, 'video')).toThrow(
      AppError,
    )
    expect(() => validateMediaParams(free, { prompt: 'x', duration: '0' }, 'video')).toThrow(
      AppError,
    )
  })
})

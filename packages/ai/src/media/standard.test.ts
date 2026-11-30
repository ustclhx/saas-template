import { describe, expect, it } from 'vitest'
import { parseMediaSchema } from './params.ts'
import {
  fixedDurationOf,
  fromStandard,
  isStandardValue,
  mapFallbackMediaParams,
  standardFieldOf,
  standardUnits,
  toStandard,
} from './standard.ts'

const fileId = '019bb460-a610-7000-8000-000000000001'

// fal FLUX schnell：image_size 枚举对照；square_hd 与 square 都是 1:1，只能有一个进入对照表
const falImage = parseMediaSchema({
  type: 'object',
  properties: {
    prompt: { type: 'string', minLength: 1, 'x-standard': { param: 'prompt' } },
    image_size: {
      type: 'string',
      enum: ['square_hd', 'square', 'landscape_16_9', 'portrait_16_9', 'landscape_4_3'],
      default: 'landscape_4_3',
      'x-standard': {
        param: 'aspect_ratio',
        values: {
          square: '1:1',
          landscape_16_9: '16:9',
          portrait_16_9: '9:16',
          landscape_4_3: '4:3',
        },
      },
    },
    num_images: { type: 'integer', minimum: 1, maximum: 4, 'x-standard': { param: 'num_outputs' } },
    seed: { type: 'integer', 'x-standard': { param: 'seed' } },
    enable_safety_checker: { type: 'boolean', default: true },
  },
  required: ['prompt'],
})

// Replicate FLUX schnell：aspect_ratio 原样使用标准写法
const replicateImage = parseMediaSchema({
  type: 'object',
  properties: {
    prompt: { type: 'string', 'x-standard': { param: 'prompt' } },
    aspect_ratio: {
      type: 'string',
      enum: ['1:1', '16:9', '9:16', '21:9'],
      default: '1:1',
      'x-standard': { param: 'aspect_ratio' },
    },
    num_outputs: {
      type: 'integer',
      minimum: 1,
      maximum: 4,
      'x-standard': { param: 'num_outputs' },
    },
    output_format: { type: 'string', enum: ['webp', 'png'], default: 'webp' },
  },
  required: ['prompt'],
  'x-media': { unitsParam: 'num_outputs' },
})

// fal Wan：按帧数出视频，帧数 = 秒 × 16 + 1
const framesVideo = parseMediaSchema({
  type: 'object',
  properties: {
    prompt: { type: 'string', 'x-standard': { param: 'prompt' } },
    num_frames: {
      type: 'integer',
      minimum: 17,
      maximum: 161,
      default: 81,
      'x-standard': { param: 'duration', scale: 16, offset: 1, round: 'nearest' },
    },
    resolution: {
      type: 'string',
      enum: ['480p', '580p', '720p'],
      default: '720p',
      'x-standard': { param: 'resolution' },
    },
    reference: { type: 'string', format: 'file', 'x-standard': { param: 'image' } },
  },
  required: ['prompt'],
  'x-media': { unitsParam: 'num_frames' },
})

// kie Seedance：字符串秒数
const kieVideo = parseMediaSchema({
  type: 'object',
  properties: {
    prompt: { type: 'string', 'x-standard': { param: 'prompt' } },
    duration: {
      type: 'string',
      enum: ['5', '10'],
      default: '5',
      'x-standard': { param: 'duration' },
    },
    resolution: { type: 'string', enum: ['480p', '720p'], 'x-standard': { param: 'resolution' } },
  },
  required: ['prompt'],
})

// 无时长字段、固定 5 秒的主模型
const fixedVideo = parseMediaSchema({
  type: 'object',
  properties: { prompt: { type: 'string', 'x-standard': { param: 'prompt' } } },
  required: ['prompt'],
  'x-media': { fixedDuration: 5 },
})

describe('标准取值写法', () => {
  it('比例 w:h 正整数、分辨率 <数字>p、时长正数、张数正整数、种子整数', () => {
    expect(isStandardValue('aspect_ratio', '16:9')).toBe(true)
    for (const value of ['16x9', '0:1', '1.5:1', '16:9 ', 1])
      expect(isStandardValue('aspect_ratio', value)).toBe(false)
    expect(isStandardValue('resolution', '720p')).toBe(true)
    for (const value of ['720', 'hd', '0p', '720P'])
      expect(isStandardValue('resolution', value)).toBe(false)
    expect(isStandardValue('duration', 2.5)).toBe(true)
    for (const value of [0, -1, '5', Number.NaN])
      expect(isStandardValue('duration', value)).toBe(false)
    expect(isStandardValue('num_outputs', 2)).toBe(true)
    for (const value of [0, 1.5, '2']) expect(isStandardValue('num_outputs', value)).toBe(false)
    expect(isStandardValue('seed', -3)).toBe(true)
    expect(isStandardValue('seed', 1.5)).toBe(false)
    expect(isStandardValue('prompt', 'hi')).toBe(true)
    expect(isStandardValue('image', fileId)).toBe(true)
  })
})

describe('toStandard / fromStandard', () => {
  it('枚举对照：fal image_size: square → 标准 1:1 → Replicate aspect_ratio: 1:1；专属字段进 extras', () => {
    const { standard, extras, unmapped } = toStandard(falImage, {
      prompt: 'cat',
      image_size: 'square',
      num_images: 2,
      seed: 7,
      enable_safety_checker: false,
    })
    expect(standard).toEqual({ prompt: 'cat', aspect_ratio: '1:1', num_outputs: 2, seed: 7 })
    expect(extras).toEqual({ enable_safety_checker: false })
    expect(unmapped).toEqual([])
    expect(fromStandard(replicateImage, standard)).toEqual({
      ok: true,
      params: { prompt: 'cat', aspect_ratio: '1:1', num_outputs: 2 },
    })
    // 反向：Replicate → fal
    expect(
      fromStandard(
        falImage,
        toStandard(replicateImage, { prompt: 'cat', aspect_ratio: '16:9' }).standard,
      ),
    ).toEqual({ ok: true, params: { prompt: 'cat', image_size: 'landscape_16_9' } })
  })

  it('缺省的已标注字段用默认值换算', () => {
    expect(toStandard(falImage, { prompt: 'cat' }).standard).toEqual({
      prompt: 'cat',
      aspect_ratio: '4:3',
    })
  })

  it('无法表达的取值：目标枚举没有该比例，或主模型取值不在对照表', () => {
    expect(fromStandard(falImage, { prompt: 'cat', aspect_ratio: '21:9' })).toEqual({
      ok: false,
      unsupported: [{ param: 'aspect_ratio', value: '21:9' }],
    })
    expect(fromStandard(replicateImage, { aspect_ratio: '4:3', num_outputs: 5 })).toEqual({
      ok: false,
      unsupported: [
        { param: 'aspect_ratio', value: '4:3' },
        { param: 'num_outputs', value: 5 },
      ],
    })
    expect(toStandard(falImage, { prompt: 'cat', image_size: 'square_hd' })).toMatchObject({
      standard: { prompt: 'cat' },
      unmapped: [{ field: 'image_size', param: 'aspect_ratio', value: 'square_hd' }],
    })
  })

  it('目标没有对应字段的标准参数不传，目标用自身默认值', () => {
    expect(fromStandard(kieVideo, { prompt: 'p', seed: 3, duration: 5 })).toEqual({
      ok: true,
      params: { prompt: 'p', duration: '5' },
    })
  })

  it('数值倍数与偏移：帧数 ↔ 秒，取整', () => {
    expect(toStandard(framesVideo, { prompt: 'p', num_frames: 81 }).standard.duration).toBe(5)
    expect(toStandard(framesVideo, { prompt: 'p', num_frames: 80 }).standard.duration).toBe(4.9375)
    expect(fromStandard(framesVideo, { duration: 5 })).toEqual({
      ok: true,
      params: { num_frames: 81 },
    })
    // 5.03 秒 × 16 + 1 = 81.48 → nearest 81
    expect(fromStandard(framesVideo, { duration: 5.03 })).toEqual({
      ok: true,
      params: { num_frames: 81 },
    })
    // 超出字段范围
    expect(fromStandard(framesVideo, { duration: 20 })).toMatchObject({ ok: false })
  })

  it('不声明取整时，整数字段得到小数即无法表达；floor / ceil 分别取整', () => {
    const schema = (round?: string) =>
      parseMediaSchema({
        type: 'object',
        properties: {
          frames: {
            type: 'integer',
            'x-standard': { param: 'duration', scale: 16, ...(round ? { round } : {}) },
          },
        },
      })
    expect(fromStandard(schema(), { duration: 5.1 })).toEqual({
      ok: false,
      unsupported: [{ param: 'duration', value: 5.1 }],
    })
    expect(fromStandard(schema(), { duration: 5 })).toEqual({ ok: true, params: { frames: 80 } })
    expect(fromStandard(schema('floor'), { duration: 5.1 })).toEqual({
      ok: true,
      params: { frames: 81 },
    })
    expect(fromStandard(schema('ceil'), { duration: 5.1 })).toEqual({
      ok: true,
      params: { frames: 82 },
    })
    expect(fromStandard(schema('nearest'), { duration: 5.1 })).toEqual({
      ok: true,
      params: { frames: 82 },
    })
  })

  it('纯数字字符串计量：kie duration "10" ↔ 标准 10 秒，不在枚举内的秒数无法表达', () => {
    expect(toStandard(kieVideo, { prompt: 'p', duration: '10' }).standard.duration).toBe(10)
    expect(fromStandard(kieVideo, { duration: 10 })).toEqual({
      ok: true,
      params: { duration: '10' },
    })
    expect(fromStandard(kieVideo, { duration: 7 })).toEqual({
      ok: false,
      unsupported: [{ param: 'duration', value: 7 }],
    })
    // 帧数主模型 → kie：81 帧 = 5 秒 → "5"；分辨率取主模型默认 720p
    expect(
      fromStandard(kieVideo, toStandard(framesVideo, { prompt: 'p', num_frames: 81 }).standard),
    ).toEqual({ ok: true, params: { prompt: 'p', duration: '5', resolution: '720p' } })
  })

  it('分辨率与参考图原样传递，目标不支持的分辨率无法表达', () => {
    const { standard } = toStandard(framesVideo, {
      prompt: 'p',
      resolution: '480p',
      reference: fileId,
    })
    expect(standard).toEqual({ prompt: 'p', duration: 5, resolution: '480p', image: fileId })
    expect(fromStandard(kieVideo, { ...standard, resolution: '580p' })).toEqual({
      ok: false,
      unsupported: [{ param: 'resolution', value: '580p' }],
    })
  })

  it('固定时长：主模型作为标准时长 5 秒；目标固定时长只接受相同秒数', () => {
    expect(fixedDurationOf(fixedVideo)).toBe(5)
    expect(toStandard(fixedVideo, { prompt: 'p' }).standard).toEqual({ prompt: 'p', duration: 5 })
    expect(fromStandard(kieVideo, toStandard(fixedVideo, { prompt: 'p' }).standard)).toEqual({
      ok: true,
      params: { prompt: 'p', duration: '5' },
    })
    expect(fromStandard(fixedVideo, { prompt: 'p', duration: 5 })).toEqual({
      ok: true,
      params: { prompt: 'p' },
    })
    expect(fromStandard(fixedVideo, { prompt: 'p', duration: 10 })).toEqual({
      ok: false,
      unsupported: [{ param: 'duration', value: 10 }],
    })
  })

  it('布尔与数字枚举的对照表按原生取值类型还原', () => {
    const schema = parseMediaSchema({
      type: 'object',
      properties: {
        hd: {
          type: 'boolean',
          'x-standard': { param: 'resolution', values: { true: '1080p', false: '720p' } },
        },
        len: {
          type: 'integer',
          enum: [1, 2],
          'x-standard': { param: 'duration', values: { 1: 5, 2: 10 } },
        },
      },
    })
    expect(toStandard(schema, { hd: true, len: 2 }).standard).toEqual({
      resolution: '1080p',
      duration: 10,
    })
    expect(fromStandard(schema, { resolution: '720p', duration: 5 })).toEqual({
      ok: true,
      params: { hd: false, len: 1 },
    })
  })
})

describe('标准单位计量', () => {
  it('按标注换算为张数或秒数；未标注沿用 unitsParam 原值，缺省为 1', () => {
    expect(standardUnits(falImage, 'image', { prompt: 'p', num_images: 3 })).toBe(3)
    expect(standardUnits(falImage, 'image', { prompt: 'p' })).toBe(1)
    expect(standardUnits(framesVideo, 'video', { prompt: 'p', num_frames: 161 })).toBe(10)
    expect(standardUnits(framesVideo, 'video', { prompt: 'p' })).toBe(5)
    expect(standardUnits(kieVideo, 'video', { prompt: 'p', duration: '10' })).toBe(10)
    expect(standardUnits(fixedVideo, 'video', { prompt: 'p' })).toBe(5)
    const plain = parseMediaSchema({
      type: 'object',
      properties: { prompt: { type: 'string' }, seconds: { type: 'number' } },
      'x-media': { unitsParam: 'seconds' },
    })
    expect(standardUnits(plain, 'video', { prompt: 'p', seconds: 4 })).toBe(4)
    expect(standardUnits(plain, 'video', { prompt: 'p' })).toBe(1)
    expect(standardFieldOf(framesVideo, 'duration')).toBe('num_frames')
    expect(standardFieldOf(plain, 'duration')).toBeUndefined()
  })
})

describe('备用候选参数换算', () => {
  it('主参数经标准参数换算为备用原生字段，专属字段不带给备用', () => {
    expect(
      mapFallbackMediaParams(falImage, replicateImage, {
        prompt: 'p',
        image_size: 'square',
        num_images: 2,
        enable_safety_checker: false,
      }),
    ).toEqual({ ok: true, params: { prompt: 'p', aspect_ratio: '1:1', num_outputs: 2 } })
    // 主模型默认值也参与换算：未提交 image_size 时按默认 landscape_4_3 → 4:3，备用表达不了
    expect(mapFallbackMediaParams(falImage, replicateImage, { prompt: 'p' })).toEqual({
      ok: false,
      unsupported: ['aspect_ratio'],
    })
  })

  it('没有标准写法的主取值（未进对照表）在备用声明了该参数时视为无法表达', () => {
    expect(
      mapFallbackMediaParams(falImage, replicateImage, { prompt: 'p', image_size: 'square_hd' }),
    ).toEqual({ ok: false, unsupported: ['aspect_ratio'] })
  })

  it('固定时长换算为备用帧数或字符串秒数', () => {
    expect(mapFallbackMediaParams(fixedVideo, framesVideo, { prompt: 'p' })).toEqual({
      ok: true,
      params: { prompt: 'p', num_frames: 81 },
    })
    expect(mapFallbackMediaParams(fixedVideo, kieVideo, { prompt: 'p' })).toEqual({
      ok: true,
      params: { prompt: 'p', duration: '5' },
    })
  })

  it('未标注字段按 paramMap 改名或同名透传；备用没有的字段丢弃', () => {
    const plain = parseMediaSchema({
      type: 'object',
      properties: {
        prompt: { type: 'string' },
        image_size: { type: 'string' },
        extra: { type: 'string' },
      },
    })
    const target = parseMediaSchema({
      type: 'object',
      properties: { text: { type: 'string' }, size: { type: 'string' } },
    })
    expect(
      mapFallbackMediaParams(
        plain,
        target,
        { prompt: 'p', image_size: 'square', extra: 'x' },
        { prompt: 'text', image_size: 'size' },
      ),
    ).toEqual({ ok: true, params: { text: 'p', size: 'square' } })
    // 主模型已标注、备用未声明该标准参数：按同名透传
    const untagged = parseMediaSchema({
      type: 'object',
      properties: { prompt: { type: 'string' }, image_size: { type: 'string' } },
    })
    expect(
      mapFallbackMediaParams(falImage, untagged, { prompt: 'p', image_size: 'square_hd' }),
    ).toEqual({ ok: true, params: { prompt: 'p', image_size: 'square_hd' } })
  })
})

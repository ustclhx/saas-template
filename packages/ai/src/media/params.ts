import { AppError } from '@saas/shared'
import { z } from 'zod'
import { parseAcceptanceFaultMetadata } from '../fault.ts'
import {
  isFixedDuration,
  isNumericStringEnum,
  mediaUnitsValue,
  parseStandardMapping,
  type StandardMapping,
  StandardMappingError,
  type StandardMediaParam,
} from './standard.ts'

export { mediaUnitsValue }

const configurationError = (field?: string, reason?: string) =>
  new AppError(
    'MEDIA_SCHEMA_INVALID',
    field === undefined
      ? 'Media model parameter schema is not supported'
      : `Media model parameter ${field} is invalid: ${reason}`,
    { status: 503, ...(field === undefined ? {} : { details: { field, reason } }) },
  )
const rootKeys = new Set([
  'type',
  'properties',
  'required',
  'additionalProperties',
  'title',
  'description',
  '$schema',
  'x-media',
  'x-acceptance-fault',
])
const fieldKeys = new Set([
  'type',
  'enum',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'minLength',
  'maxLength',
  'pattern',
  'format',
  'default',
  'title',
  'description',
  'x-standard',
])
const plainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const fieldSchema = z.object({
  type: z.enum(['string', 'number', 'integer', 'boolean']),
  enum: z
    .array(z.union([z.string(), z.number().finite(), z.boolean()]))
    .min(1)
    .optional(),
  minimum: z.number().finite().optional(),
  maximum: z.number().finite().optional(),
  exclusiveMinimum: z.number().finite().optional(),
  exclusiveMaximum: z.number().finite().optional(),
  multipleOf: z.number().finite().positive().optional(),
  minLength: z.number().int().nonnegative().optional(),
  maxLength: z.number().int().nonnegative().optional(),
  pattern: z.string().optional(),
  format: z.enum(['file', 'uuid']).optional(),
  title: z.string().optional(),
  description: z.string().optional(),
  default: z.unknown().optional(),
  'x-standard': z.unknown().optional(),
})

export type MediaProperty = Omit<z.infer<typeof fieldSchema>, 'x-standard'> & {
  /** 字段对应的标准媒体参数及取值换算（见 standard.ts） */
  'x-standard'?: StandardMapping | undefined
}
export type MediaParams = Record<string, string | number | boolean>
export interface MediaSchema {
  type: 'object'
  properties: Record<string, MediaProperty>
  required: string[]
  'x-media'?:
    | {
        unitsParam?: string | undefined
        /** 没有时长字段的视频模型的固定时长（秒），只用于备用计量比较 */
        fixedDuration?: number | undefined
      }
    | undefined
}

/** 显式计量字段须为数字，或取值全为纯数字字符串的枚举。 */
function unitsField(field: Record<string, unknown> | undefined): boolean {
  if (!field) return false
  if (field.type === 'number' || field.type === 'integer') return true
  return isNumericStringEnum(field)
}

/** 首版表单只支持平面标量字段；未知校验关键字必须拒绝，不能静默忽略而放行。 */
export function parseMediaSchema(schema: Record<string, unknown> | null): MediaSchema {
  if (
    schema?.type !== 'object' ||
    !plainObject(schema.properties) ||
    Object.keys(schema).some((key) => !rootKeys.has(key)) ||
    (schema.additionalProperties !== undefined && schema.additionalProperties !== false) ||
    (schema.required !== undefined &&
      (!Array.isArray(schema.required) ||
        schema.required.some(
          (key) =>
            typeof key !== 'string' ||
            !Object.hasOwn(schema.properties as Record<string, unknown>, key),
        )))
  )
    throw configurationError()
  const properties: Record<string, Record<string, unknown>> = {}
  for (const [name, field] of Object.entries(schema.properties)) {
    if (
      !plainObject(field) ||
      !fieldSchema.safeParse(field).success ||
      !['string', 'number', 'integer', 'boolean'].includes(String(field.type)) ||
      Object.keys(field).some((key) => !fieldKeys.has(key)) ||
      (field.format !== undefined && field.format !== 'file' && field.format !== 'uuid')
    )
      throw configurationError()
    if (field.format === 'file' && field.type !== 'string') throw configurationError()
    properties[name] = field
  }
  // 标准参数声明：未知参数、取值不合法或两个字段对应同一标准参数时拒绝，并指出字段与原因。
  const standardOwners = new Map<StandardMediaParam, string>()
  const normalized: Record<string, Record<string, unknown>> = {}
  for (const [name, field] of Object.entries(properties)) {
    if (!Object.hasOwn(field, 'x-standard')) {
      normalized[name] = field
      continue
    }
    let mapping: StandardMapping
    try {
      mapping = parseStandardMapping(field['x-standard'], field as MediaProperty)
    } catch (error) {
      if (error instanceof StandardMappingError) throw configurationError(name, error.reason)
      throw error
    }
    const other = standardOwners.get(mapping.param)
    if (other !== undefined)
      throw configurationError(name, `${mapping.param} is already declared by ${other}`)
    standardOwners.set(mapping.param, name)
    normalized[name] = { ...field, 'x-standard': mapping }
  }
  const media = schema['x-media']
  if (Object.hasOwn(schema, 'x-acceptance-fault'))
    parseAcceptanceFaultMetadata(schema['x-acceptance-fault'])
  if (
    media !== undefined &&
    (!plainObject(media) ||
      Object.keys(media).some((key) => key !== 'unitsParam' && key !== 'fixedDuration') ||
      (media.unitsParam !== undefined && typeof media.unitsParam !== 'string'))
  )
    throw configurationError()
  if (plainObject(media) && media.fixedDuration !== undefined) {
    if (!isFixedDuration(media.fixedDuration))
      throw configurationError('x-media.fixedDuration', 'must be a positive number of seconds')
    const durationField = standardOwners.get('duration')
    if (durationField !== undefined)
      throw configurationError(
        'x-media.fixedDuration',
        `cannot be combined with duration field ${durationField}`,
      )
  }
  const unitsParam = plainObject(media) ? media.unitsParam : undefined
  if (
    plainObject(media) &&
    media.unitsParam !== undefined &&
    !unitsField(properties[String(unitsParam)])
  )
    throw configurationError()
  const parsed = {
    ...schema,
    ...(standardOwners.size > 0 ? { properties: normalized } : {}),
    required: schema.required ?? [],
  } as unknown as MediaSchema
  // 提前构建校验器，让正则等配置错误在表单打开时即可暴露。
  createMediaParamsValidator(parsed)
  return parsed
}

/** 浏览器与服务端共用 JSON Schema 转换，默认值和约束均以服务端语义为准。 */
export function createMediaParamsValidator(schema: MediaSchema, kind?: 'image' | 'video') {
  const properties = Object.fromEntries(
    Object.entries(schema.properties).map(([name, { 'x-standard': _standard, ...field }]) => [
      name,
      // 标准参数声明只用于换算，不交给 zod
      { ...field, ...(field.format === 'file' ? { format: 'uuid' } : {}) },
    ]),
  )
  let validator: z.ZodType<MediaParams>
  try {
    validator = z.fromJSONSchema({
      ...schema,
      properties,
      additionalProperties: false,
      'x-media': undefined,
      'x-acceptance-fault': undefined,
    } as Parameters<typeof z.fromJSONSchema>[0]) as z.ZodType<MediaParams>
  } catch {
    throw configurationError()
  }
  if (!kind) return validator
  const unitsParam = schema['x-media']?.unitsParam ?? (kind === 'image' ? 'num_images' : 'duration')
  return validator.superRefine((params, context) => {
    const units = mediaUnitsValue(params[unitsParam] ?? 1)
    if (
      units === undefined ||
      !Number.isFinite(units) ||
      units <= 0 ||
      (kind === 'image' && !Number.isSafeInteger(units))
    )
      context.addIssue({
        code: 'custom',
        path: [unitsParam],
        message: 'Media units must be positive',
      })
  })
}

import type { MediaParams, MediaProperty, MediaSchema } from './params.ts'

// 标准媒体参数：与服务商无关的参数与取值写法。只新增、不改变已有参数含义（规格「标准媒体参数」）。
// 本文件只含纯函数，经 @saas/ai/client 供浏览器使用，不能引入数据库或 Provider。

type StandardKind = 'text' | 'ratio' | 'resolution' | 'positive' | 'count' | 'integer' | 'file'

export const STANDARD_MEDIA_PARAMS = {
  prompt: { kind: 'text' },
  negative_prompt: { kind: 'text' },
  /** 画面比例 `w:h`，w、h 为正整数，如 `16:9` */
  aspect_ratio: { kind: 'ratio' },
  /** 分辨率 `<数字>p`，如 `720p` */
  resolution: { kind: 'resolution' },
  /** 时长（秒，正数）；视频计量参数 */
  duration: { kind: 'positive' },
  /** 张数（正整数）；图片计量参数 */
  num_outputs: { kind: 'count' },
  seed: { kind: 'integer' },
  /** 参考图（文件 ID）；首版只支持单张 */
  image: { kind: 'file' },
} as const satisfies Record<string, { kind: StandardKind }>

export type StandardMediaParam = keyof typeof STANDARD_MEDIA_PARAMS
export const STANDARD_MEDIA_PARAM_NAMES = Object.keys(STANDARD_MEDIA_PARAMS) as StandardMediaParam[]
export type StandardValue = string | number
export type StandardMediaParams = Partial<Record<StandardMediaParam, StandardValue>>

/** 各媒体类型按哪个标准参数计量：图片按张，视频按秒。 */
export const STANDARD_UNITS_PARAM = {
  image: 'num_outputs',
  video: 'duration',
} as const satisfies Record<'image' | 'video', StandardMediaParam>

export type StandardRound = 'nearest' | 'floor' | 'ceil'
/** 字段级 `x-standard`：`values` 为原生 → 标准的对照表；数值换算为 原生 = 标准 × scale + offset。 */
export interface StandardMapping {
  param: StandardMediaParam
  values?: Record<string, StandardValue> | undefined
  scale?: number | undefined
  offset?: number | undefined
  round?: StandardRound | undefined
}

// 部分服务商（如 kie 的 Seedance、Kling）把时长定义为字符串枚举 "5"/"10"；只接受纯数字字符串，按数值计量。
const NUMERIC_STRING = /^(?:0|[1-9]\d*)(?:\.\d+)?$/

/** 计量字段的值：数字原样返回，纯数字字符串按数值返回，其余返回 undefined（视为无效）。 */
export function mediaUnitsValue(value: unknown): number | undefined {
  if (typeof value === 'number') return value
  if (typeof value === 'string' && NUMERIC_STRING.test(value)) return Number(value)
  return undefined
}

/** 取值全为纯数字字符串的枚举，按数值处理（计量与数值换算共用）。 */
export function isNumericStringEnum(field: {
  type?: unknown
  enum?: readonly unknown[] | undefined
}): boolean {
  return (
    field.type === 'string' &&
    Array.isArray(field.enum) &&
    field.enum.length > 0 &&
    field.enum.every((value) => typeof value === 'string' && NUMERIC_STRING.test(value))
  )
}

const numericField = (field: MediaProperty) =>
  field.type === 'number' || field.type === 'integer' || isNumericStringEnum(field)
/** 对照表可用的原生取值：字段 enum，布尔字段未写 enum 时为 true / false。 */
const nativeOptions = (field: MediaProperty) =>
  field.enum ?? (field.type === 'boolean' ? [true, false] : undefined)
const kindOf = (param: StandardMediaParam): StandardKind => STANDARD_MEDIA_PARAMS[param].kind
const numericKind = (kind: StandardKind) =>
  kind === 'positive' || kind === 'count' || kind === 'integer'
const RATIO = /^([1-9]\d*):([1-9]\d*)$/
const RESOLUTION = /^[1-9]\d*p$/

export function isStandardMediaParam(param: unknown): param is StandardMediaParam {
  return typeof param === 'string' && Object.hasOwn(STANDARD_MEDIA_PARAMS, param)
}

/** 标准取值写法校验：比例 `w:h` 正整数、分辨率 `<数字>p`、时长正数、张数正整数、种子整数。 */
export function isStandardValue(param: StandardMediaParam, value: unknown): value is StandardValue {
  switch (kindOf(param)) {
    case 'text':
    case 'file':
      return typeof value === 'string'
    case 'ratio':
      return typeof value === 'string' && RATIO.test(value)
    case 'resolution':
      return typeof value === 'string' && RESOLUTION.test(value)
    case 'positive':
      return typeof value === 'number' && Number.isFinite(value) && value > 0
    case 'count':
      return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    case 'integer':
      return typeof value === 'number' && Number.isSafeInteger(value)
  }
}

export class StandardMappingError extends Error {
  // 显式字段而非参数属性：evals CLI 用 Node 原生类型剥离运行，不支持需转译的语法。
  readonly reason: string
  constructor(reason: string) {
    super(reason)
    this.reason = reason
  }
}
const invalid = (reason: string): never => {
  throw new StandardMappingError(reason)
}
const plainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const mappingKeys = new Set(['param', 'values', 'scale', 'offset', 'round'])

/**
 * 解析并校验字段的 `x-standard`（parseMediaSchema 调用）：未知标准参数拒绝；对照表的原生取值须在字段 enum 内、
 * 标准值合法且反查唯一；数值换算只用于数值字段（或纯数字字符串枚举）。失败抛 StandardMappingError。
 */
export function parseStandardMapping(raw: unknown, field: MediaProperty): StandardMapping {
  if (!plainObject(raw)) return invalid('x-standard must be an object')
  for (const key of Object.keys(raw))
    if (!mappingKeys.has(key)) invalid(`unknown x-standard key ${key}`)
  const { param, values, scale, offset, round } = raw
  if (!isStandardMediaParam(param)) return invalid(`unknown standard parameter ${String(param)}`)
  const kind = kindOf(param)
  const numericTransform = scale !== undefined || offset !== undefined || round !== undefined
  if (values !== undefined && numericTransform)
    invalid('values cannot be combined with scale, offset or round')
  if (kind === 'text' && (field.type !== 'string' || field.format === 'file'))
    invalid(`${param} requires a string field`)
  if (kind === 'file' && field.format !== 'file') invalid(`${param} requires a file field`)
  if ((kind === 'text' || kind === 'file') && (values !== undefined || numericTransform))
    invalid(`${param} does not support value conversion`)
  if (values !== undefined) {
    if (!plainObject(values) || Object.keys(values).length === 0)
      invalid('values must be a non-empty object')
    const options = nativeOptions(field)
    if (!options) invalid('values requires an enum or boolean field')
    const allowed = new Set(options?.map(String))
    const seen = new Map<string, string>()
    for (const [native, standard] of Object.entries(values as Record<string, unknown>)) {
      if (!allowed.has(native)) invalid(`value ${native} is not in the field enum`)
      if (!isStandardValue(param, standard))
        invalid(`value ${native} maps to an invalid ${param} ${JSON.stringify(standard)}`)
      const key = JSON.stringify(standard)
      const other = seen.get(key)
      if (other !== undefined) invalid(`values ${other} and ${native} both map to ${key}`)
      seen.set(key, native)
    }
    return { param, values: values as Record<string, StandardValue> }
  }
  if (numericKind(kind)) {
    if (!numericField(field))
      invalid(`${param} requires a number, integer or numeric-string enum field`)
  } else if (field.type !== 'string') invalid(`${param} requires a string field`)
  if (!numericTransform) return { param }
  if (!numericKind(kind)) invalid(`scale, offset and round only apply to numeric parameters`)
  if (scale !== undefined && (typeof scale !== 'number' || !Number.isFinite(scale) || scale <= 0))
    invalid('scale must be a positive number')
  if (offset !== undefined && (typeof offset !== 'number' || !Number.isFinite(offset)))
    invalid('offset must be a finite number')
  if (round !== undefined && round !== 'nearest' && round !== 'floor' && round !== 'ceil')
    invalid('round must be nearest, floor or ceil')
  return {
    param,
    ...(scale === undefined ? {} : { scale: scale as number }),
    ...(offset === undefined ? {} : { offset: offset as number }),
    ...(round === undefined ? {} : { round: round as StandardRound }),
  }
}

/** 校验根级 `x-media.fixedDuration`：正数秒。 */
export function isFixedDuration(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

/** 各字段的标准对应（已由 parseMediaSchema 校验）。 */
export function standardFields(
  schema: MediaSchema,
): Array<{ name: string; field: MediaProperty; mapping: StandardMapping }> {
  return Object.entries(schema.properties).flatMap(([name, field]) =>
    field['x-standard'] ? [{ name, field, mapping: field['x-standard'] }] : [],
  )
}

/** 对应某个标准参数的字段名；没有标注时返回 undefined。 */
export function standardFieldOf(schema: MediaSchema, param: StandardMediaParam) {
  return standardFields(schema).find(({ mapping }) => mapping.param === param)?.name
}

/** 根级声明的固定时长（秒）；没有声明时返回 undefined。 */
export function fixedDurationOf(schema: MediaSchema): number | undefined {
  return schema['x-media']?.fixedDuration
}

// 浮点换算后的微小误差（如 0.1 × 3）不应让整数判断失败。
const tidy = (value: number) => {
  const rounded = Math.round(value)
  return Math.abs(value - rounded) < 1e-9 ? rounded : value
}

/** 单个原生值 → 标准值；无法换算时返回 undefined。 */
function nativeToStandard(mapping: StandardMapping, value: unknown): StandardValue | undefined {
  const { param } = mapping
  let standard: unknown
  if (mapping.values) {
    const key = String(value)
    standard = Object.hasOwn(mapping.values, key) ? mapping.values[key] : undefined
  } else if (numericKind(kindOf(param))) {
    const native = mediaUnitsValue(value)
    if (native === undefined) return undefined
    standard = tidy((native - (mapping.offset ?? 0)) / (mapping.scale ?? 1))
  } else standard = value
  return isStandardValue(param, standard) ? standard : undefined
}

const applyRound = (value: number, round: StandardRound | undefined) => {
  if (round === 'floor') return Math.floor(value)
  if (round === 'ceil') return Math.ceil(value)
  if (round === 'nearest') return Math.round(value)
  return value
}

const withinRange = (field: MediaProperty, value: number) =>
  (field.minimum === undefined || value >= field.minimum) &&
  (field.maximum === undefined || value <= field.maximum) &&
  (field.exclusiveMinimum === undefined || value > field.exclusiveMinimum) &&
  (field.exclusiveMaximum === undefined || value < field.exclusiveMaximum)

/** 单个标准值 → 原生值；字段表达不了时返回 undefined。完整约束仍由备用 schema 校验器最终把关。 */
function standardToNative(
  field: MediaProperty,
  mapping: StandardMapping,
  standard: StandardValue,
): string | number | boolean | undefined {
  if (mapping.values) {
    const native = Object.entries(mapping.values).find(([, value]) => value === standard)?.[0]
    return native === undefined
      ? undefined
      : nativeOptions(field)?.find((value) => String(value) === native)
  }
  let native: string | number
  if (typeof standard === 'number') {
    const scaled = tidy(standard * (mapping.scale ?? 1) + (mapping.offset ?? 0))
    const value = applyRound(scaled, mapping.round)
    if (field.type === 'integer' && !Number.isSafeInteger(value)) return undefined
    if (field.type === 'number' || field.type === 'integer') {
      if (!withinRange(field, value)) return undefined
      native = value
    } else native = String(value)
  } else {
    if (field.type !== 'string') return undefined
    native = standard
  }
  if (field.enum && !field.enum.some((value) => value === native)) return undefined
  return native
}

export interface UnmappedValue {
  /** 原生字段名 */
  field: string
  param: StandardMediaParam
  value: unknown
}

/**
 * 原生参数 → 标准参数。已标注字段换算为标准值（缺省时用字段默认值；根级 fixedDuration 作为标准时长）；
 * 未标注字段原样放入 `extras`；已标注但取值没有标准写法的放入 `unmapped`（如 fal `square_hd` 未进对照表）。
 */
export function toStandard(
  schema: MediaSchema,
  params: Readonly<Record<string, unknown>>,
): { standard: StandardMediaParams; extras: MediaParams; unmapped: UnmappedValue[] } {
  const standard: StandardMediaParams = {}
  const extras: MediaParams = {}
  const unmapped: UnmappedValue[] = []
  for (const [name, field] of Object.entries(schema.properties)) {
    const mapping = field['x-standard']
    const value = Object.hasOwn(params, name) ? params[name] : undefined
    if (!mapping) {
      if (value !== undefined) extras[name] = value as string | number | boolean
      continue
    }
    const effective = value ?? field.default
    if (effective === undefined) continue
    const converted = nativeToStandard(mapping, effective)
    if (converted === undefined)
      unmapped.push({ field: name, param: mapping.param, value: effective })
    else standard[mapping.param] = converted
  }
  const fixed = fixedDurationOf(schema)
  if (fixed !== undefined && standard.duration === undefined) standard.duration = fixed
  return { standard, extras, unmapped }
}

export interface UnsupportedValue {
  param: StandardMediaParam
  value: StandardValue
}

/**
 * 标准参数 → 目标 schema 的原生参数。目标没有对应字段的标准参数不传（目标用自身默认值）；
 * 目标声明了 fixedDuration 而没有时长字段时，标准时长必须等于该固定时长。
 * 任一取值无法表达时返回 `{ ok: false, unsupported }`。
 */
export function fromStandard(
  schema: MediaSchema,
  standard: Readonly<StandardMediaParams>,
): { ok: true; params: MediaParams } | { ok: false; unsupported: UnsupportedValue[] } {
  const params: MediaParams = {}
  const unsupported: UnsupportedValue[] = []
  const mapped = new Set<StandardMediaParam>()
  for (const { name, field, mapping } of standardFields(schema)) {
    mapped.add(mapping.param)
    const value = standard[mapping.param]
    if (value === undefined) continue
    const native = standardToNative(field, mapping, value)
    if (native === undefined) unsupported.push({ param: mapping.param, value })
    else params[name] = native
  }
  const fixed = fixedDurationOf(schema)
  if (
    fixed !== undefined &&
    !mapped.has('duration') &&
    standard.duration !== undefined &&
    standard.duration !== fixed
  )
    unsupported.push({ param: 'duration', value: standard.duration })
  return unsupported.length > 0 ? { ok: false, unsupported } : { ok: true, params }
}

/**
 * 按标准单位计算计量（图片张数、视频秒数），供备用计量比较使用。
 * 计量标准参数有字段标注时按标注换算；视频无时长字段而声明了 fixedDuration 时取固定时长；
 * 其余按 `x-media.unitsParam`（缺省 num_images / duration）的原值，缺省为 1，与现行 unitsLimit 一致。
 * 无法换算时返回 undefined。
 */
export function standardUnits(
  schema: MediaSchema,
  kind: 'image' | 'video',
  params: Readonly<Record<string, unknown>>,
): number | undefined {
  const param = STANDARD_UNITS_PARAM[kind]
  const { standard } = toStandard(schema, params)
  const value = standard[param]
  if (value !== undefined) return value as number
  const name = standardFieldOf(schema, param)
  if (name !== undefined)
    // 已标注：请求与默认值都没给出时按 1 计量（与现行 unitsLimit 一致），否则是取值无法换算。
    return params[name] === undefined && schema.properties[name]?.default === undefined
      ? 1
      : undefined
  const unitsParam = schema['x-media']?.unitsParam ?? (kind === 'image' ? 'num_images' : 'duration')
  const units = mediaUnitsValue(params[unitsParam] ?? 1)
  return units !== undefined && Number.isFinite(units) && units > 0 ? units : undefined
}

export type FallbackRoute =
  | { field: string; via: 'standard'; standard: StandardMediaParam; target: string }
  | { field: string; via: 'native'; target: string }
  | { field: string; via: 'dropped' }

/**
 * 未标注的计量字段按原值视为标准计量（与 standardUnits 的旧口径一致）：
 * 让旧配置与已标注的模型之间也能按标准单位比较。
 */
export function withImplicitUnits(schema: MediaSchema, kind: 'image' | 'video'): MediaSchema {
  const param = STANDARD_UNITS_PARAM[kind]
  if (standardFieldOf(schema, param) !== undefined) return schema
  const name = schema['x-media']?.unitsParam ?? (kind === 'image' ? 'num_images' : 'duration')
  const field = schema.properties[name]
  if (!field || field['x-standard'] || !numericField(field)) return schema
  return {
    ...schema,
    properties: { ...schema.properties, [name]: { ...field, 'x-standard': { param } } },
  }
}

/** 主模型每个字段传给备用的方式；两份 schema 先补上隐式计量标注。 */
export function fallbackRoutes(
  primary: MediaSchema,
  fallback: MediaSchema,
  paramMap: Readonly<Record<string, string>> | undefined,
): FallbackRoute[] {
  const byStandard = new Map(
    standardFields(fallback).map(({ name, mapping }) => [mapping.param, name]),
  )
  const provided = new Set(standardFields(primary).map(({ mapping }) => mapping.param))
  if (fixedDurationOf(primary) !== undefined) provided.add('duration')
  return Object.entries(primary.properties).map(([field, property]): FallbackRoute => {
    const standard = property['x-standard']?.param
    const target = standard === undefined ? undefined : byStandard.get(standard)
    if (standard !== undefined && target !== undefined)
      return { field, via: 'standard', standard, target }
    const native = paramMap?.[field] ?? field
    const targetField = fallback.properties[native]
    const occupied = targetField?.['x-standard'] && provided.has(targetField['x-standard'].param)
    return targetField && !occupied
      ? { field, via: 'native', target: native }
      : { field, via: 'dropped' }
  })
}

/**
 * 备用候选的原生参数（provider-compatible-media-params D3）。受理时逐请求换算与保存时的兼容性报告
 * （fallback-report.ts）共用这一实现，字段去向由 `fallbackRoutes` 决定：
 * - 主模型已标注字段经标准参数换算为备用的原生字段（备用声明了该标准参数时，标准对应优先于 paramMap）；
 * - 其余字段按 `paramMap` 改名或同名透传；目标字段已被标准换算占用或不存在时视为主模型专属字段，不传；
 * - 备用声明了某标准参数而主模型的取值无法表达（没有标准写法或备用表达不了）时返回 `unsupported`。
 * 传入 `kind` 时先补隐式计量标注（withImplicitUnits），未标注的计量字段也按标准张数或秒数换算。
 * 结果仍须交给备用 schema 校验（补默认值、检查必填与约束）；计量比较见 standardUnits。
 */
export function mapFallbackMediaParams(
  primarySchema: MediaSchema,
  fallbackSchema: MediaSchema,
  params: Readonly<Record<string, unknown>>,
  paramMap?: Readonly<Record<string, string>>,
  kind?: 'image' | 'video',
): { ok: true; params: MediaParams } | { ok: false; unsupported: StandardMediaParam[] } {
  const primary = kind ? withImplicitUnits(primarySchema, kind) : primarySchema
  const fallback = kind ? withImplicitUnits(fallbackSchema, kind) : fallbackSchema
  const routes = fallbackRoutes(primary, fallback, paramMap)
  const standardRouted = new Set(routes.flatMap((r) => (r.via === 'standard' ? [r.field] : [])))
  const { standard, unmapped } = toStandard(primary, params)
  const unsupported = new Set<StandardMediaParam>()
  for (const { field, param } of unmapped) if (standardRouted.has(field)) unsupported.add(param)
  const converted = fromStandard(fallback, standard)
  if (!converted.ok) for (const { param } of converted.unsupported) unsupported.add(param)
  if (unsupported.size > 0 || !converted.ok) return { ok: false, unsupported: [...unsupported] }
  const result: MediaParams = { ...converted.params }
  for (const route of routes) {
    if (route.via !== 'native' || !Object.hasOwn(params, route.field)) continue
    const value = params[route.field]
    if (value !== undefined && !Object.hasOwn(result, route.target))
      result[route.target] = value as string | number | boolean
  }
  return { ok: true, params: result }
}

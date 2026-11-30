import type { MediaParams, MediaProperty, MediaSchema } from './params.ts'
import {
  fixedDurationOf,
  fromStandard,
  isNumericStringEnum,
  STANDARD_MEDIA_PARAMS,
  STANDARD_UNITS_PARAM,
  type StandardMapping,
  type StandardMediaParam,
  type StandardMediaParams,
  type StandardValue,
  standardFieldOf,
  standardFields,
  toStandard,
} from './standard.ts'

/**
 * 媒体备用模型的兼容性报告（provider-compatible-media-params D3，规格「备用模型配置」）。
 * 纯函数，经 @saas/ai/client 供后台实时显示；保存时由 models.ts 调用并在有错误时拒绝。
 *
 * 字段去向（`fallbackRoutes`，受理时换算 `convertFallbackParams` 用同一份规则）：
 * - 主字段与备用字段对应同一标准参数：按标准参数换算（优先于 paramMap）；
 * - 否则按 paramMap 改名或同名透传原生值，目标字段已被标准换算占用时不透传；
 * - 都不成立时为主模型专属字段，不传给备用（备用用自身默认值）。
 * 计量字段未标注时（旧配置的 `x-media.unitsParam` / num_images / duration）按原值视为标准张数或秒数。
 */

type MediaKind = 'image' | 'video'
type NativeValue = string | number | boolean

export interface FallbackReportError {
  /** 出问题的字段：主模型字段、备用必填字段或 `x-media.fixedDuration` */
  field: string
  reason: string
}

export interface FallbackUnsupportedValues {
  /** 主模型字段名（用户填写表单时看到的参数） */
  param: string
  /** 字段对应的标准参数；改名透传的字段没有 */
  standard?: StandardMediaParam | undefined
  /** 选用这些主模型取值时跳过该备用；取值无法逐个列出时为空，由 reason 说明 */
  values: NativeValue[]
  reason?: string | undefined
}

export interface FallbackConversion {
  /** 主模型字段 */
  param: string
  /** 备用字段 */
  target: string
  standard: StandardMediaParam
}

export interface MediaFallbackReport {
  /** 硬错误：提示词无法传递、计量无法对应、备用必填字段无来源；非空时拒绝保存 */
  errors: FallbackReportError[]
  /** 提示：主模型这些取值备用无法表达，用户选用时跳过该备用 */
  unsupportedValues: FallbackUnsupportedValues[]
  /** 提示：主模型专属字段，不传给备用 */
  droppedFields: string[]
  /** 按标准参数换算的字段 */
  converted: FallbackConversion[]
}

export type FallbackRoute =
  | { field: string; via: 'standard'; standard: StandardMediaParam; target: string }
  | { field: string; via: 'native'; target: string }
  | { field: string; via: 'dropped' }

const numericField = (field: MediaProperty) =>
  field.type === 'number' || field.type === 'integer' || isNumericStringEnum(field)

/**
 * 未标注的计量字段按原值视为标准计量（与 standardUnits 的旧口径一致）：
 * 让旧配置与已标注的模型之间也能按标准单位比较。
 */
export function withImplicitUnits(schema: MediaSchema, kind: MediaKind): MediaSchema {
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
 * 受理时把主模型参数换算为备用的原生参数：标准对应的字段经标准参数换算，其余按改名透传，专属字段丢弃。
 * 主模型取值没有标准写法或备用无法表达时返回 `{ ok: false, unsupported }`（只含标准参数名，不含取值；
 * 调用方记为 param_unsupported）。结果仍需用备用 schema 校验。
 */
export function convertFallbackParams(
  kind: MediaKind,
  primarySchema: MediaSchema,
  fallbackSchema: MediaSchema,
  paramMap: Readonly<Record<string, string>> | undefined,
  params: Readonly<Record<string, unknown>>,
): { ok: true; params: MediaParams } | { ok: false; unsupported: StandardMediaParam[] } {
  const primary = withImplicitUnits(primarySchema, kind)
  const fallback = withImplicitUnits(fallbackSchema, kind)
  const routes = fallbackRoutes(primary, fallback, paramMap)
  const standardRouted = new Set(routes.flatMap((r) => (r.via === 'standard' ? [r.field] : [])))
  const { standard, unmapped } = toStandard(primary, params)
  const unsupported = new Set(
    unmapped.filter(({ field }) => standardRouted.has(field)).map(({ param }) => param),
  )
  const converted = fromStandard(fallback, standard)
  if (!converted.ok) for (const { param } of converted.unsupported) unsupported.add(param)
  if (unsupported.size > 0 || !converted.ok) return { ok: false, unsupported: [...unsupported] }
  const out: MediaParams = { ...converted.params }
  for (const route of routes)
    if (route.via === 'native' && Object.hasOwn(params, route.field))
      out[route.target] = params[route.field] as NativeValue
  return { ok: true, params: out }
}

// ---------------------------------------------------------------------------
// 报告
// ---------------------------------------------------------------------------

const single = (name: string, field: MediaProperty): MediaSchema => ({
  type: 'object',
  properties: { [name]: field },
  required: [],
})

/** 字段可取的有限原生取值；不可枚举时返回 undefined。 */
const finiteOptions = (field: MediaProperty): NativeValue[] | undefined =>
  field.enum ?? (field.type === 'boolean' ? [true, false] : undefined)

/** 单个主模型原生值 → 标准值；没有标准写法时返回 undefined。 */
function nativeToStandard(name: string, field: MediaProperty, value: NativeValue) {
  const { standard, unmapped } = toStandard(single(name, field), { [name]: value })
  const param = field['x-standard']?.param
  return unmapped.length > 0 || param === undefined ? undefined : standard[param]
}

/** 备用字段能否表达某个标准值（只看该字段本身，与 fromStandard 一致）。 */
const expressible = (
  name: string,
  field: MediaProperty,
  param: StandardMediaParam,
  value: StandardValue,
) => fromStandard(single(name, field), { [param]: value } as StandardMediaParams).ok

type Bound = number | undefined
/** 数值字段在标准单位下的范围（原生 = 标准 × scale + offset，scale > 0 时单调）。 */
function standardRange(field: MediaProperty, mapping: StandardMapping) {
  const toStd = (value: Bound) =>
    value === undefined ? undefined : (value - (mapping.offset ?? 0)) / (mapping.scale ?? 1)
  return {
    min: toStd(field.minimum ?? field.exclusiveMinimum),
    max: toStd(field.maximum ?? field.exclusiveMaximum),
  }
}

const isNumericParam = (param: StandardMediaParam) => {
  const kind = STANDARD_MEDIA_PARAMS[param].kind
  return kind === 'positive' || kind === 'count' || kind === 'integer'
}

const rangeText = ({ min, max }: { min: Bound; max: Bound }) => `${min ?? '-∞'}–${max ?? '∞'}`

/** 备用字段可表达的标准取值（有限时）。 */
function fallbackStandardOptions(name: string, field: MediaProperty) {
  const options = finiteOptions(field)
  if (!options) return undefined
  return options.flatMap((value) => {
    const standard = nativeToStandard(name, field, value)
    return standard === undefined ? [] : [standard]
  })
}

/**
 * 标准换算字段的取值覆盖：返回主模型无法传给备用的原生取值（可枚举时），
 * 或不可枚举时的说明；完全覆盖时返回 undefined。
 */
function standardCoverage(
  primaryName: string,
  primaryField: MediaProperty,
  targetName: string,
  targetField: MediaProperty,
  param: StandardMediaParam,
): { values: NativeValue[]; reason?: string; total?: number } | undefined {
  const options = finiteOptions(primaryField)
  if (options) {
    const values = options.filter((value) => {
      const standard = nativeToStandard(primaryName, primaryField, value)
      return standard === undefined || !expressible(targetName, targetField, param, standard)
    })
    return values.length > 0 ? { values, total: options.length } : undefined
  }
  const accepted = fallbackStandardOptions(targetName, targetField)
  if (accepted)
    return { values: [], reason: `fallback only accepts ${accepted.map(String).join(', ')}` }
  const primaryMapping = primaryField['x-standard']
  const targetMapping = targetField['x-standard']
  if (isNumericParam(param) && primaryMapping && targetMapping) {
    const p = standardRange(primaryField, primaryMapping)
    const f = standardRange(targetField, targetMapping)
    const lowOk = f.min === undefined || (p.min !== undefined && p.min >= f.min)
    const highOk = f.max === undefined || (p.max !== undefined && p.max <= f.max)
    return lowOk && highOk ? undefined : { values: [], reason: `fallback accepts ${rangeText(f)}` }
  }
  if (
    targetField.maxLength !== undefined &&
    (primaryField.maxLength === undefined || primaryField.maxLength > targetField.maxLength)
  )
    return { values: [], reason: `fallback accepts at most ${targetField.maxLength} characters` }
  return undefined
}

/** 数值字段可取值的下界与上界；枚举按取值计算，exclusive 视为同值的开区间。 */
function numericBounds(field: MediaProperty) {
  const values = field.enum?.filter((value): value is number => typeof value === 'number')
  if (values?.length)
    return {
      min: { value: Math.min(...values), exclusive: false },
      max: { value: Math.max(...values), exclusive: false },
    }
  const min =
    field.exclusiveMinimum !== undefined
      ? { value: field.exclusiveMinimum, exclusive: true }
      : field.minimum !== undefined
        ? { value: field.minimum, exclusive: false }
        : undefined
  const max =
    field.exclusiveMaximum !== undefined
      ? { value: field.exclusiveMaximum, exclusive: true }
      : field.maximum !== undefined
        ? { value: field.maximum, exclusive: false }
        : undefined
  return { min, max }
}

type NumericBound = { value: number; exclusive: boolean } | undefined

function lowerCovered(primary: NumericBound, fallback: NumericBound): boolean {
  if (!fallback) return true
  if (!primary) return false
  if (primary.value !== fallback.value) return primary.value > fallback.value
  return primary.exclusive || !fallback.exclusive
}

function upperCovered(primary: NumericBound, fallback: NumericBound): boolean {
  if (!fallback) return true
  if (!primary) return false
  if (primary.value !== fallback.value) return primary.value < fallback.value
  return primary.exclusive || !fallback.exclusive
}

/**
 * 改名透传字段的逐字段兼容（沿用 add-media-provider-fallback 的规则）。
 * `typeMismatch` 表示任何取值都无法传递；其余为部分取值或长度、范围不覆盖。
 */
function nativeIncompatibility(
  primary: MediaProperty,
  fallback: MediaProperty,
): { reason: string; values?: NativeValue[]; typeMismatch?: boolean } | undefined {
  const typeOk =
    primary.type === fallback.type || (primary.type === 'integer' && fallback.type === 'number')
  if (!typeOk)
    return {
      reason: `type ${primary.type} is not accepted as ${fallback.type}`,
      typeMismatch: true,
    }
  if ((primary.format ?? null) !== (fallback.format ?? null))
    return { reason: 'format differs', typeMismatch: true }
  if (fallback.enum) {
    if (!primary.enum) return { reason: 'fallback only accepts a fixed set of values' }
    const missing = primary.enum.filter((value) => !fallback.enum?.includes(value))
    if (missing.length)
      return {
        reason: `values ${missing.map(String).join(', ')} are not accepted`,
        values: missing,
      }
  }
  if (primary.type === 'number' || primary.type === 'integer') {
    const p = numericBounds(primary)
    const f = numericBounds(fallback)
    if (!lowerCovered(p.min, f.min) || !upperCovered(p.max, f.max))
      return { reason: 'numeric range is not covered by the fallback' }
    if (
      fallback.multipleOf !== undefined &&
      (primary.multipleOf === undefined ||
        !Number.isInteger(primary.multipleOf / fallback.multipleOf)) &&
      !primary.enum?.every((value) => Number.isInteger(Number(value) / (fallback.multipleOf ?? 1)))
    )
      return { reason: 'multipleOf is not compatible' }
  }
  if (primary.type === 'string') {
    if (
      fallback.maxLength !== undefined &&
      (primary.maxLength === undefined || primary.maxLength > fallback.maxLength) &&
      !primary.enum?.every((value) => String(value).length <= (fallback.maxLength ?? 0))
    )
      return { reason: 'maxLength is not covered by the fallback' }
    if (
      fallback.minLength !== undefined &&
      (primary.minLength ?? 0) < fallback.minLength &&
      !primary.enum?.every((value) => String(value).length >= (fallback.minLength ?? 0))
    )
      return { reason: 'minLength is not covered by the fallback' }
    if (fallback.pattern !== undefined && fallback.pattern !== primary.pattern && !primary.enum)
      return { reason: 'pattern differs' }
  }
  return undefined
}

/** 主模型可能的计量（标准单位）：有限取值、范围，或没有计量字段时的固定值。 */
type UnitsDomain = { values: number[] } | { range: { min: Bound; max: Bound } }

function primaryUnitsDomain(
  schema: MediaSchema,
  kind: MediaKind,
): { field?: string | undefined; domain: UnitsDomain } {
  const param = STANDARD_UNITS_PARAM[kind]
  const name = standardFieldOf(schema, param)
  const field = name === undefined ? undefined : schema.properties[name]
  if (name !== undefined && field?.['x-standard']) {
    const options = finiteOptions(field)
    if (!options)
      return { field: name, domain: { range: standardRange(field, field['x-standard']) } }
    const values = options.flatMap((value) => {
      const standard = nativeToStandard(name, field, value)
      return typeof standard === 'number' ? [standard] : []
    })
    return { field: name, domain: { values } }
  }
  const fixed = kind === 'video' ? fixedDurationOf(schema) : undefined
  // 没有计量字段时按 1 计量（与 unitsLimit 的旧口径一致）
  return { domain: { values: [fixed ?? 1] } }
}

/** 备用不接受计量输入时实际生成的计量（标准单位）：字段默认值、固定时长或 1。 */
function fallbackDefaultUnits(schema: MediaSchema, kind: MediaKind): number | undefined {
  const param = STANDARD_UNITS_PARAM[kind]
  const name = standardFieldOf(schema, param)
  if (name !== undefined) {
    const field = schema.properties[name]
    if (field?.default === undefined) return 1
    const standard = nativeToStandard(name, field, field.default as NativeValue)
    return typeof standard === 'number' ? standard : undefined
  }
  return (kind === 'video' ? fixedDurationOf(schema) : undefined) ?? 1
}

const unitName = (kind: MediaKind) => (kind === 'image' ? 'images' : 'seconds')

function checkUnits(
  kind: MediaKind,
  primary: MediaSchema,
  fallback: MediaSchema,
  routes: readonly FallbackRoute[],
  report: MediaFallbackReport,
) {
  const param = STANDARD_UNITS_PARAM[kind]
  const { field: primaryField, domain } = primaryUnitsDomain(primary, kind)
  const errorField = primaryField ?? param
  const fallbackField = standardFieldOf(fallback, param)
  const routed =
    fallbackField !== undefined &&
    (primaryField !== undefined || (kind === 'video' && fixedDurationOf(primary) !== undefined))
  if (routed) {
    const target = fallback.properties[fallbackField] as MediaProperty
    if (primaryField !== undefined)
      report.converted.push({ param: primaryField, target: fallbackField, standard: param })
    if ('range' in domain) {
      // 主模型计量为连续范围：只能提示，受理时超出部分跳过该备用
      const field = primary.properties[primaryField as string] as MediaProperty
      const coverage = standardCoverage(primaryField as string, field, fallbackField, target, param)
      if (coverage)
        report.unsupportedValues.push({ param: errorField, standard: param, ...coverage })
      return
    }
    if (primaryField !== undefined) {
      const field = primary.properties[primaryField] as MediaProperty
      const coverage = standardCoverage(primaryField, field, fallbackField, target, param)
      if (coverage && coverage.values.length > 0 && coverage.values.length === coverage.total)
        report.errors.push({
          field: errorField,
          reason: `${unitName(kind)} cannot be matched: the fallback accepts none of the primary values`,
        })
      else if (coverage)
        report.unsupportedValues.push({
          param: errorField,
          standard: param,
          values: coverage.values,
        })
      return
    }
    // 主模型声明固定时长：备用必须能表达该时长
    const [fixed] = domain.values
    if (fixed === undefined || !expressible(fallbackField, target, param, fixed))
      report.errors.push({
        field: 'x-media.fixedDuration',
        reason: `the fallback cannot generate ${fixed} ${unitName(kind)}`,
      })
    return
  }
  // 备用拿不到主模型的计量：按自身默认值生成，必须与主模型每个可能的计量相同
  const generated = fallbackDefaultUnits(fallback, kind)
  const matches =
    'values' in domain &&
    domain.values.length > 0 &&
    domain.values.every((value) => value === generated)
  if (!matches) {
    const possible =
      'values' in domain ? domain.values.map(String).join(', ') : rangeText(domain.range)
    report.errors.push({
      field: errorField,
      reason: `${unitName(kind)} cannot be matched: the fallback always generates ${generated ?? 'an unknown number of'} ${unitName(kind)} while the primary may request ${possible}`,
    })
    return
  }
  // 计量一致时主模型的计量字段可以不传
  const dropped = routes.find((route) => route.field === primaryField && route.via === 'dropped')
  if (dropped) report.droppedFields.push(dropped.field)
}

export interface FallbackReportPrimary {
  kind: MediaKind
  schema: MediaSchema
  /** 主模型定价；按秒计费时要求有可换算的时长字段 */
  pricing?: unknown
}

/**
 * 主模型与一个备用之间的兼容性报告。`errors` 非空时拒绝保存；
 * `unsupportedValues` 与 `droppedFields` 只作提示（规格「备用模型配置」）。
 */
export function mediaFallbackReport(
  { kind, schema, pricing }: FallbackReportPrimary,
  fallbackSchema: MediaSchema,
  paramMap: Readonly<Record<string, string>> | undefined,
): MediaFallbackReport {
  const report: MediaFallbackReport = {
    errors: [],
    unsupportedValues: [],
    droppedFields: [],
    converted: [],
  }
  const primary = withImplicitUnits(schema, kind)
  const fallback = withImplicitUnits(fallbackSchema, kind)
  for (const source of Object.keys(paramMap ?? {}))
    if (!Object.hasOwn(primary.properties, source))
      report.errors.push({ field: source, reason: 'not a parameter of the primary model' })
  const routes = fallbackRoutes(primary, fallback, paramMap)
  const nativeTargets = new Map<string, string>()
  for (const route of routes) {
    if (route.via !== 'native') continue
    const other = nativeTargets.get(route.target)
    if (other !== undefined)
      report.errors.push({
        field: route.field,
        reason: `maps to ${route.target} together with ${other}`,
      })
    nativeTargets.set(route.target, route.field)
  }

  const unitsParam = STANDARD_UNITS_PARAM[kind]
  const unitsField = standardFieldOf(primary, unitsParam)
  const promptField =
    standardFieldOf(primary, 'prompt') ??
    (Object.hasOwn(primary.properties, 'prompt') ? 'prompt' : undefined)

  for (const route of routes) {
    const field = primary.properties[route.field] as MediaProperty
    const isPrompt = route.field === promptField
    if (route.field === unitsField) continue
    if (route.via === 'dropped') {
      if (isPrompt)
        report.errors.push({ field: route.field, reason: 'the fallback has no prompt parameter' })
      else report.droppedFields.push(route.field)
      continue
    }
    const target = fallback.properties[route.target] as MediaProperty
    if (route.via === 'standard') {
      report.converted.push({ param: route.field, target: route.target, standard: route.standard })
      const coverage = standardCoverage(route.field, field, route.target, target, route.standard)
      if (coverage)
        report.unsupportedValues.push({
          param: route.field,
          standard: route.standard,
          values: coverage.values,
          ...(coverage.reason === undefined ? {} : { reason: coverage.reason }),
        })
      continue
    }
    const problem = nativeIncompatibility(field, target)
    if (!problem) continue
    if (isPrompt && problem.typeMismatch)
      report.errors.push({
        field: route.field,
        reason: `the prompt cannot be passed: ${problem.reason}`,
      })
    else
      report.unsupportedValues.push({
        param: route.field,
        values: problem.values ?? [],
        reason: problem.reason,
      })
  }

  checkUnits(kind, primary, fallback, routes, report)
  if (
    kind === 'video' &&
    unitsField === undefined &&
    fixedDurationOf(primary) !== undefined &&
    (pricing as { mode?: unknown } | null | undefined)?.mode === 'per_unit'
  )
    report.errors.push({
      field: 'x-media.fixedDuration',
      reason:
        'per-second pricing needs a duration parameter; fixedDuration only applies to fallback comparison',
    })

  // 备用必填字段：须由主模型始终提供（必填或有默认值、固定时长），或备用自身有默认值
  const primaryRequired = new Set(primary.required)
  for (const required of fallback.required) {
    if (fallback.properties[required]?.default !== undefined) continue
    const sources = routes.filter((route) => route.via !== 'dropped' && route.target === required)
    const always = sources.some(
      (route) =>
        primaryRequired.has(route.field) || primary.properties[route.field]?.default !== undefined,
    )
    const byFixed =
      kind === 'video' &&
      fallback.properties[required]?.['x-standard']?.param === 'duration' &&
      standardFieldOf(primary, 'duration') === undefined &&
      fixedDurationOf(primary) !== undefined
    if (always || byFixed) continue
    report.errors.push({
      field: required,
      reason:
        sources.length > 0
          ? `the fallback requires ${required} but the primary may omit ${sources[0]?.field}`
          : `the fallback requires ${required}, which has no standard counterpart or default`,
    })
  }
  return report
}

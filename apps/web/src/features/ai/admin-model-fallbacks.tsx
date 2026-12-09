import {
  MAX_MODEL_FALLBACKS,
  type MediaFallbackReport,
  type ModelFallback,
  mediaFallbackReport,
  parseMediaSchema,
} from '@saas/ai/client'
import { Button, cn, Input, Select, SelectContent, SelectItem, SelectTrigger } from '@saas/ui'
import { useId, useMemo } from 'react'
import { m } from '../../paraglide-admin/messages.js'
import { modelKindLabel } from '../admin/labels.ts'

type Kind = 'text' | 'image' | 'video'

/** 备用模型下拉的候选（全部已登记模型的摘要，见 listAdminFallbackOptions）。 */
export interface FallbackOption {
  readonly key: string
  readonly displayName: string | null
  readonly kind: Kind
  readonly provider: string
  readonly enabled: boolean
  /** 媒体模型的参数 schema，用于实时计算兼容性报告 */
  readonly paramsSchema?: Record<string, unknown> | null | undefined
}

export interface FallbackDraft {
  modelKey: string
  /** 参数映射按行编辑，保存时去掉空行再组成对象。 */
  params: { from: string; to: string }[]
}

export function fallbackDrafts(fallbacks: readonly ModelFallback[] | undefined): FallbackDraft[] {
  return (fallbacks ?? []).map(({ modelKey, paramMap }) => ({
    modelKey,
    params: Object.entries(paramMap ?? {}).map(([from, to]) => ({ from, to })),
  }))
}

const paramMapOf = (params: FallbackDraft['params']) =>
  Object.fromEntries(
    params
      .map(({ from, to }) => [from.trim(), to.trim()] as const)
      .filter(([from, to]) => from !== '' && to !== ''),
  )

/**
 * 按表单草稿实时计算兼容性报告（与保存校验同一函数，provider-compatible-media-params D3）。
 * 文本模型、未选模型或任一 schema 暂不可解析时返回 undefined（保存时由服务端给出原因）。
 */
export function draftFallbackReport(
  primary: { kind: Kind; paramsSchema: string; pricing?: unknown },
  option: FallbackOption | undefined,
  params: FallbackDraft['params'],
): MediaFallbackReport | undefined {
  if (primary.kind === 'text' || !option || option.kind !== primary.kind) return undefined
  try {
    const schema = parseMediaSchema(JSON.parse(primary.paramsSchema))
    const fallback = parseMediaSchema(
      option.paramsSchema ?? { type: 'object', properties: {}, required: [] },
    )
    const paramMap = paramMapOf(params)
    return mediaFallbackReport(
      { kind: primary.kind, schema, pricing: primary.pricing },
      fallback,
      Object.keys(paramMap).length > 0 ? paramMap : undefined,
    )
  } catch {
    return undefined
  }
}

/** 组装保存载荷；有未选择模型的行时返回 undefined，由调用方提示。 */
export function fallbacksPayload(kind: Kind, drafts: readonly FallbackDraft[]) {
  if (drafts.some(({ modelKey }) => modelKey === '')) return undefined
  return drafts.map(({ modelKey, params }) => {
    const paramMap = paramMapOf(params)
    // 文本模型不支持参数映射（共用校验会拒绝），切换类型后残留的行直接丢弃。
    return kind !== 'text' && Object.keys(paramMap).length > 0
      ? { modelKey, paramMap }
      : { modelKey }
  })
}

/**
 * 第 `index` 个备用可选的模型：同类型、非自身、服务商与主模型及其他备用都不同。
 * 已选中但不再符合条件的模型仍列出，便于看到并由服务端校验给出原因。
 */
export function selectableFallbacks(
  options: readonly FallbackOption[],
  primary: { kind: Kind; key: string; provider: string },
  value: readonly FallbackDraft[],
  index: number,
): FallbackOption[] {
  const providerOf = (key: string) => options.find((option) => option.key === key)?.provider
  const taken = new Set([
    primary.provider,
    ...value.filter((_, i) => i !== index).map(({ modelKey }) => providerOf(modelKey)),
  ])
  const current = value[index]?.modelKey
  return options.filter(
    (option) =>
      option.key === current ||
      (option.kind === primary.kind && option.key !== primary.key && !taken.has(option.provider)),
  )
}

const optionLabel = (option: FallbackOption) =>
  `${option.displayName ? `${option.displayName} · ` : ''}${option.key} — ${option.provider}${
    option.enabled ? '' : m.admin_disabled_suffix()
  }`

/**
 * 备用模型有序列表（add-media-provider-fallback 7.1）：下拉只列同类型、非自身、
 * 服务商与主模型及其他备用不同的模型；完整校验在服务端共用函数中进行。
 */
export function FallbacksEditor({
  idPrefix,
  kind,
  modelKey,
  provider,
  options,
  paramsSchema,
  pricingMode,
  value,
  disabled,
  onChange,
}: {
  idPrefix: string
  kind: Kind
  modelKey: string
  provider: string
  /** 主模型参数 schema 的草稿 JSON */
  paramsSchema: string
  /** 主模型计费方式：按秒计费要求有时长字段 */
  pricingMode: string
  options: readonly FallbackOption[]
  value: readonly FallbackDraft[]
  /** 外层 fieldset 的禁用态不会进入 Radix Select，需显式传入 */
  disabled: boolean
  onChange: (value: FallbackDraft[]) => void
}) {
  const hintId = useId()
  const primary = { kind, key: modelKey, provider }
  const hasCandidates = selectableFallbacks(options, primary, [], 0).length > 0
  const update = (index: number, patch: Partial<FallbackDraft>) =>
    onChange(value.map((entry, i) => (i === index ? { ...entry, ...patch } : entry)))
  const remove = (index: number) => onChange(value.filter((_, i) => i !== index))
  const moveUp = (index: number) =>
    onChange(
      value.map((entry, i) => value[i === index ? i - 1 : i === index - 1 ? index : i] ?? entry),
    )

  return (
    <fieldset disabled={disabled} className="grid min-w-0 gap-3" aria-describedby={hintId}>
      <legend className="mb-3 font-medium">{m.admin_fallback_models()}</legend>
      <p id={hintId} className="text-muted-foreground text-body">
        {m.admin_fallback_models_hint({ max: MAX_MODEL_FALLBACKS })}
      </p>
      {value.map((entry, index) => {
        const id = `${idPrefix}-fallback-${index}`
        const selectable = selectableFallbacks(options, primary, value, index)
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: 行按位置编辑，没有稳定 ID；顺序变化时整体重绘即可。
          <div key={index} className="grid min-w-0 gap-3 rounded-md border p-4">
            <div className="grid gap-2">
              <label className="font-medium text-body" htmlFor={id}>
                {m.admin_fallback_n({ n: index + 1 })}
              </label>
              <Select
                disabled={disabled}
                value={entry.modelKey}
                onValueChange={(next) => update(index, { modelKey: next })}
              >
                <SelectTrigger
                  id={id}
                  className="w-full"
                  placeholder={m.admin_choose_fallback_model()}
                />
                <SelectContent>
                  {selectable.map((option, optionIndex) => (
                    <SelectItem key={option.key} index={optionIndex} value={option.key}>
                      {optionLabel(option)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            {kind !== 'text' && (
              <FallbackReport
                kind={kind}
                paramsSchema={paramsSchema}
                pricingMode={pricingMode}
                option={options.find((option) => option.key === entry.modelKey)}
                params={entry.params}
              />
            )}
            {kind !== 'text' && (
              <ParamMapEditor
                id={id}
                rows={entry.params}
                onChange={(params) => update(index, { params })}
              />
            )}
            <div className="flex flex-wrap gap-2">
              {index > 0 && (
                <Button type="button" variant="outline" size="sm" onClick={() => moveUp(index)}>
                  {m.admin_move_fallback_up()}
                </Button>
              )}
              <Button type="button" variant="ghost" size="sm" onClick={() => remove(index)}>
                {m.admin_remove_fallback()}
              </Button>
            </div>
          </div>
        )
      })}
      {!hasCandidates && value.length === 0 ? (
        <p className="text-muted-foreground text-body">
          {/* 类型名嵌在句中：英文用小写 */}
          {m.admin_no_fallback_candidates({ kind: modelKindLabel(kind).text.toLowerCase() })}
        </p>
      ) : (
        <Button
          type="button"
          variant="outline"
          className="w-fit"
          disabled={value.length >= MAX_MODEL_FALLBACKS}
          onClick={() => onChange([...value, { modelKey: '', params: [] }])}
        >
          {m.admin_add_fallback_model()}
        </Button>
      )}
    </fieldset>
  )
}

/** 一个备用的兼容性报告：错误阻止保存，其余为提示。 */
function FallbackReport({
  kind,
  paramsSchema,
  pricingMode,
  option,
  params,
}: {
  kind: Kind
  paramsSchema: string
  pricingMode: string
  option: FallbackOption | undefined
  params: FallbackDraft['params']
}) {
  const report = useMemo(
    () =>
      draftFallbackReport({ kind, paramsSchema, pricing: { mode: pricingMode } }, option, params),
    [kind, paramsSchema, pricingMode, option, params],
  )
  if (!report) return null
  const clean =
    report.errors.length === 0 &&
    report.unsupportedValues.length === 0 &&
    report.droppedFields.length === 0
  return (
    <div className="grid min-w-0 gap-1 text-body">
      <p className="font-medium">{m.admin_fallback_report()}</p>
      {report.errors.map(({ field, reason }) => (
        <p key={`${field}:${reason}`} className="text-destructive">
          {m.admin_fallback_report_error({ field, reason })}
        </p>
      ))}
      {report.converted.length > 0 && (
        <p className="text-muted-foreground">
          {m.admin_fallback_report_converted({
            pairs: report.converted
              .map(({ param, target, standard }) => `${param} → ${target} (${standard})`)
              .join(', '),
          })}
        </p>
      )}
      {report.unsupportedValues.map(({ param, values, reason }) => (
        <p key={param} className="text-warning">
          {values.length > 0
            ? m.admin_fallback_report_values({ param, values: values.map(String).join(', ') })
            : m.admin_fallback_report_reason({ param, reason: reason ?? '' })}
        </p>
      ))}
      {report.droppedFields.length > 0 && (
        <p className="text-muted-foreground">
          {m.admin_fallback_report_dropped({ fields: report.droppedFields.join(', ') })}
        </p>
      )}
      {clean && <p className="text-muted-foreground">{m.admin_fallback_report_ok()}</p>}
    </div>
  )
}

function ParamMapEditor({
  id,
  rows,
  onChange,
}: {
  id: string
  rows: readonly FallbackDraft['params'][number][]
  onChange: (rows: FallbackDraft['params']) => void
}) {
  const set = (index: number, patch: Partial<FallbackDraft['params'][number]>) =>
    onChange(rows.map((row, i) => (i === index ? { ...row, ...patch } : row)))
  return (
    <div className="grid min-w-0 gap-2">
      <p className="font-medium text-body">{m.admin_fallback_param_map()}</p>
      <p className="text-muted-foreground text-body">{m.admin_fallback_param_map_hint()}</p>
      {/* 640 以下每条映射上下堆叠（两个输入框并排时各只有六十多像素宽），映射之间 gap-4 加分隔线；
          640 及以上保持一行，间距与原来一致。没有映射时不渲染外层，免得多出一档 gap */}
      {rows.length > 0 && (
        <div className="grid min-w-0 gap-4 sm:gap-2">
          {rows.map((row, index) => (
            <div
              // biome-ignore lint/suspicious/noArrayIndexKey: 映射行按位置编辑，没有稳定 ID。
              key={index}
              className={cn(
                'flex flex-col gap-4 sm:flex-row sm:flex-wrap sm:items-end sm:gap-2',
                index > 0 && 'border-t pt-4 sm:border-t-0 sm:pt-0',
              )}
            >
              <label
                className="grid min-w-0 gap-1.5 text-body sm:flex-1 sm:gap-2"
                htmlFor={`${id}-from-${index}`}
              >
                {m.admin_fallback_primary_param()}
                <Input
                  id={`${id}-from-${index}`}
                  className="font-mono"
                  value={row.from}
                  onChange={(event) => set(index, { from: event.target.value })}
                />
              </label>
              <label
                className="grid min-w-0 gap-1.5 text-body sm:flex-1 sm:gap-2"
                htmlFor={`${id}-to-${index}`}
              >
                {m.admin_fallback_target_param()}
                <Input
                  id={`${id}-to-${index}`}
                  className="font-mono"
                  value={row.to}
                  onChange={(event) => set(index, { to: event.target.value })}
                />
              </label>
              {/* 常规尺寸（设计规范 §4 触控目标）：桌面与输入框并排；手机上另起一行靠左，也不另分大小 */}
              <Button
                type="button"
                variant="ghost"
                className="self-start sm:self-auto"
                onClick={() => onChange(rows.filter((_, i) => i !== index))}
              >
                {m.admin_remove_param_mapping()}
              </Button>
            </div>
          ))}
        </div>
      )}
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="w-fit"
        onClick={() => onChange([...rows, { from: '', to: '' }])}
      >
        {m.admin_add_param_mapping()}
      </Button>
    </div>
  )
}

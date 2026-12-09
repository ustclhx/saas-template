import { AppError } from '@saas/shared'
import {
  Button,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  Switch,
  Textarea,
} from '@saas/ui'
import { Link, useRouter } from '@tanstack/react-router'
import { useEffect, useId, useState } from 'react'
import { m } from '../../paraglide-admin/messages.js'
import { isStepUpCancelled, type StepUpCancelled } from '../admin/step-up/client.ts'
import { useStepUpCall } from '../admin/step-up/step-up-provider.tsx'
import {
  type FallbackDraft,
  FallbacksEditor,
  fallbackDrafts,
  fallbacksPayload,
} from './admin-model-fallbacks.tsx'
import {
  CHARGE_ON_VALUES,
  DEFAULT_CHARGE_ON,
  PARAMS_SCHEMA_TEMPLATES,
  PRICING_UNITS,
  parseAdminParamsSchema,
} from './admin-model-params.ts'
import {
  copyAdminModel,
  type getAdminModelForm,
  saveAdminModel,
  setAdminModelEnabled,
} from './admin-models.functions.ts'
import { MODEL_DISPLAY_NAME_MAX_LENGTH } from './admin-models.schema.ts'

export type AdminModelForm = Awaited<ReturnType<typeof getAdminModelForm>>
export type AdminModelRow = NonNullable<AdminModelForm['model']>
type Data = AdminModelForm
type ModelRow = AdminModelRow
type Kind = ModelRow['kind']
type Mode = 'per_call' | 'token' | 'per_unit'

const ERRORS: Record<string, string> = {
  get MISSING_TOKEN_LIMITS() {
    return m.admin_per_call_text_models_require_input_and_output()
  },
  get INVALID_PRICING() {
    return m.admin_pricing_is_invalid_check_the_required_fields_for()
  },
  get MEDIA_PROVIDER_DISABLED() {
    return m.admin_choose_an_enabled_media_provider()
  },
  get MODEL_PROVIDER_UNAVAILABLE() {
    return m.admin_workers_ai_is_unavailable_on_this_runtime_choose()
  },
  get MODEL_KEY_TAKEN() {
    return m.admin_another_model_already_uses_this_key()
  },
}

/** 参数结构校验的原因码 → 后台语言文案；不是参数结构错误时返回 undefined */
export function paramsSchemaMessage(details: Record<string, unknown> | undefined) {
  switch (details?.reason) {
    case 'invalid_json':
      return m.admin_params_schema_invalid_json()
    case 'not_object':
      return m.admin_params_schema_not_object()
    case 'text_config':
      return m.admin_params_schema_text_config({ field: String(details.field ?? 'x-text') })
    case 'media':
      return m.admin_params_schema_media()
    default:
      return undefined
  }
}

/** 表单状态：数值字段保留输入的字符串，提交时再转换 */
interface Draft {
  key: string
  displayName: string
  kind: Kind
  provider: string
  providerModelId: string
  paramsSchema: string
  tags: string
  sort: string
  enabled: boolean
  supportsTools: boolean
  fallbacks: FallbackDraft[]
  mode: Mode
  credits: string
  chargeOn: string
  maxInputTokens: string
  maxOutputTokens: string
  inputPer1k: string
  outputPer1k: string
  minCharge: string
  unit: string
  perUnit: string
  multipliers: string
}

const str = (value: unknown) => (value === undefined || value === null ? '' : String(value))

function pricingDraft(pricing: Record<string, unknown>) {
  const limits = (pricing.limits ?? {}) as Record<string, unknown>
  return {
    mode: pricing.mode as Mode,
    credits: str(pricing.credits),
    chargeOn: str(pricing.chargeOn),
    maxInputTokens: str(limits.maxInputTokens),
    maxOutputTokens: str(limits.maxOutputTokens),
    inputPer1k: str(pricing.inputPer1k),
    outputPer1k: str(pricing.outputPer1k),
    minCharge: str(pricing.minCharge),
    unit: str(pricing.unit) || 'image',
    perUnit: str(pricing.perUnit),
    multipliers: pricing.multipliers ? JSON.stringify(pricing.multipliers) : '',
  }
}

export function toDraft(model: ModelRow): Draft {
  return {
    key: model.key,
    displayName: model.displayName ?? '',
    kind: model.kind,
    provider: model.provider,
    providerModelId: model.providerModelId,
    paramsSchema: JSON.stringify(model.paramsSchema ?? {}, null, 2),
    tags: model.tags.join(', '),
    sort: String(model.sort),
    enabled: model.enabled,
    supportsTools: model.supportsTools,
    fallbacks: fallbackDrafts(model.fallbacks),
    ...pricingDraft(model.pricing),
  }
}

export function newDraft(defaults: Data['defaults'], kind: Kind = 'text'): Draft {
  return {
    key: '',
    displayName: '',
    kind,
    provider: '',
    providerModelId: '',
    paramsSchema: '{}',
    tags: '',
    sort: '0',
    enabled: true,
    supportsTools: false,
    fallbacks: [],
    ...pricingDraft(defaults[kind] as Record<string, unknown>),
  }
}

/** 空字符串省略该字段，交给服务端校验；非数字原样传 NaN 也会被拒绝 */
const num = (value: string) => (value.trim() === '' ? undefined : Number(value))

function pricingOf(draft: Draft): unknown {
  const multipliers = draft.multipliers.trim() ? JSON.parse(draft.multipliers) : undefined
  switch (draft.mode) {
    case 'per_call': {
      const maxInputTokens = num(draft.maxInputTokens)
      const maxOutputTokens = num(draft.maxOutputTokens)
      return {
        mode: 'per_call',
        credits: num(draft.credits),
        ...(draft.chargeOn ? { chargeOn: draft.chargeOn } : {}),
        ...(multipliers ? { multipliers } : {}),
        ...(maxInputTokens !== undefined || maxOutputTokens !== undefined
          ? { limits: { maxInputTokens, maxOutputTokens } }
          : {}),
      }
    }
    case 'token':
      return {
        mode: 'token',
        inputPer1k: num(draft.inputPer1k),
        outputPer1k: num(draft.outputPer1k),
        minCharge: num(draft.minCharge),
      }
    case 'per_unit':
      return {
        mode: 'per_unit',
        unit: draft.unit,
        perUnit: num(draft.perUnit),
        ...(multipliers ? { multipliers } : {}),
      }
  }
}

function ParamsSchemaEditor({
  label,
  kind,
  provider,
  mediaProviders,
  value,
  disabled,
  onChange,
  onTemplate,
}: {
  label: string
  kind: Kind
  provider: string
  mediaProviders: readonly string[]
  value: string
  /** 外层 fieldset 的禁用态：它不会进入 Radix Select 的状态，需显式传入，避免禁用期间仍能打开 */
  disabled: boolean
  onChange: (value: string) => void
  onTemplate: (message: string) => void
}) {
  const id = useId()
  const templates = PARAMS_SCHEMA_TEMPLATES.filter(
    (template) =>
      template.kind === kind &&
      (kind === 'text' ||
        (template.provider === provider && mediaProviders.includes(template.provider))),
  )
  return (
    <>
      <label className="grid gap-2 text-body font-medium" htmlFor={`${id}-schema`}>
        {label}
      </label>
      <Textarea
        id={`${id}-schema`}
        className="font-mono"
        rows={12}
        spellCheck={false}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
      <label className="grid gap-2 text-body font-medium" htmlFor={`${id}-template`}>
        {m.admin_insert_reference_template()}
      </label>
      {/* 动作型选择：值固定为 ''，选中后执行插入，触发器回到占位文字 */}
      <Select
        value=""
        disabled={disabled || templates.length === 0}
        onValueChange={(templateId) => {
          const template = templates.find((item) => item.id === templateId)
          if (!template) return
          onChange(JSON.stringify(template.schema, null, 2))
          onTemplate(
            template.kind !== 'text'
              ? m.admin_reference_inserted_for_verify_the_provider_model_id({
                  modelId: template.providerModelId,
                })
              : m.admin_text_defaults_inserted(),
          )
        }}
      >
        <SelectTrigger
          id={`${id}-template`}
          className="w-full"
          placeholder={m.admin_choose_a_reference_template()}
        />
        <SelectContent>
          {templates.map((template, index) => (
            <SelectItem key={template.id} index={index} value={template.id}>
              {template.id === 'text-defaults' ? m.admin_text_schema_defaults() : template.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <p className="text-muted-foreground text-body">
        {m.admin_templates_replace_the_schema_check_the_parameters_against()}
      </p>
    </>
  )
}

/** 新建页与编辑页右上角的返回列表 */
export function BackToModels() {
  return (
    <Button asChild variant="ghost" size="sm">
      <Link to="/admin/models" search={{ offset: 0 }}>
        {m.admin_back_to_models()}
      </Link>
    </Button>
  )
}

export function ModelEditor({
  model,
  initial,
  defaults,
  mediaProviders,
  fallbackOptions,
  onSaved,
  onCopied,
}: {
  model?: ModelRow
  initial: Draft
  defaults: Data['defaults']
  mediaProviders: Data['mediaProviders']
  fallbackOptions: Data['fallbackOptions']
  /** 新建或保存成功后（页面回到列表） */
  onSaved: () => Promise<void>
  /** 复制成功后，参数是副本的 id（编辑页打开副本）；新建页没有复制 */
  onCopied?: (id: string) => Promise<void>
}) {
  const router = useRouter()
  const [draft, setDraft] = useState(initial)
  const [busy, setBusy] = useState(false)
  const [ready, setReady] = useState(false)
  const [message, setMessage] = useState('')
  const [copyKey, setCopyKey] = useState(model ? `${model.key.slice(0, 59)}-copy` : '')
  const savedParamsSchema = JSON.stringify(model?.paramsSchema ?? {}, null, 2)
  const [copyParamsSchema, setCopyParamsSchema] = useState(savedParamsSchema)
  // SSR 表单先禁用，避免 React 接管前的输入丢失或保存点击无效。
  useEffect(() => setReady(true), [])
  useEffect(() => {
    setCopyParamsSchema(savedParamsSchema)
  }, [savedParamsSchema])
  const set = (patch: Partial<Draft>) => setDraft((current) => ({ ...current, ...patch }))
  const field = (name: keyof Draft) => ({
    id: `${model?.id ?? 'new'}-${name}`,
    value: String(draft[name]),
    onChange: (event: { target: { value: string } }) => set({ [name]: event.target.value }),
  })

  // 新建模型或改动定价时为敏感操作（ai.model_save 按输入判定）：当场验证，表单草稿保留
  const saveModel = useStepUpCall(saveAdminModel, {
    action: model ? m.admin_model_title({ key: model.key }) : m.admin_new_model(),
  })
  // done 缺省时留在本页：显示已保存并刷新数据
  async function act(
    action: () => Promise<
      | { ok: true; id: string }
      | {
          ok: false
          error: string
          message?: string
          details?: { reason?: string; field?: string }
        }
      | StepUpCancelled
    >,
    done?: (id: string) => Promise<void>,
  ) {
    setBusy(true)
    try {
      const result = await action()
      if (isStepUpCancelled(result)) return
      if (result.ok) {
        if (done) {
          await done(result.id)
          return
        }
        setMessage(m.admin_saved())
        await router.invalidate()
      } else {
        setMessage(
          paramsSchemaMessage(result.details) ??
            result.message ??
            ERRORS[result.error] ??
            m.admin_save_rejected({ error: result.error }),
        )
      }
    } catch {
      setMessage(m.admin_save_unavailable_check_the_fields_multipliers_must_be())
    } finally {
      setBusy(false)
    }
  }

  function validateParamsSchema(kind: Kind, json: string) {
    try {
      parseAdminParamsSchema(kind, json)
      return true
    } catch (error) {
      setMessage(
        (error instanceof AppError ? paramsSchemaMessage(error.publicDetails) : undefined) ??
          m.admin_parameter_schema_is_invalid(),
      )
      return false
    }
  }

  function save() {
    const displayName = draft.displayName.trim()
    if (displayName.length > MODEL_DISPLAY_NAME_MAX_LENGTH) {
      setMessage(m.admin_model_display_name_too_long({ max: MODEL_DISPLAY_NAME_MAX_LENGTH }))
      return
    }
    if (!validateParamsSchema(draft.kind, draft.paramsSchema)) return
    const fallbacks = fallbacksPayload(draft.kind, draft.fallbacks)
    if (!fallbacks) {
      setMessage(m.admin_fallback_model_required())
      return
    }
    return act(
      () =>
        saveModel({
          data: {
            ...(model ? { id: model.id } : {}),
            key: draft.key,
            displayName: displayName || null,
            kind: draft.kind,
            provider: draft.provider,
            providerModelId: draft.providerModelId,
            paramsSchema: draft.paramsSchema,
            pricing: pricingOf(draft),
            tags: draft.tags.split(','),
            enabled: draft.enabled,
            supportsTools: draft.kind === 'text' && draft.supportsTools,
            fallbacks,
            sort: Number(draft.sort) || 0,
          },
        }),
      onSaved,
    )
  }

  function copy() {
    if (!model || !validateParamsSchema(model.kind, copyParamsSchema)) return
    return act(
      () =>
        copyAdminModel({ data: { id: model.id, key: copyKey, paramsSchema: copyParamsSchema } }),
      onCopied,
    )
  }

  // 页面标题由路由页显示；卡片保留可读名称供读屏与测试定位
  const title = model ? m.admin_model_title({ key: model.key }) : m.admin_new_model()
  const disabled = busy || !ready
  return (
    <article
      aria-label={title}
      aria-busy={disabled}
      id={model ? `model-${model.id}` : 'new-model-editor'}
      className="grid min-w-0 gap-4 rounded-lg border bg-card p-6 text-card-foreground"
    >
      <fieldset disabled={disabled} className="grid gap-4 sm:grid-cols-2">
        <legend className="mb-3 font-medium">{m.admin_model()}</legend>
        <label className="grid gap-2 text-body font-medium" htmlFor={`${model?.id ?? 'new'}-key`}>
          {m.admin_key()} <Input required maxLength={64} {...field('key')} />
        </label>
        <label
          className="grid gap-2 text-body font-medium"
          htmlFor={`${model?.id ?? 'new'}-displayName`}
        >
          {m.admin_model_display_name()}
          <Input maxLength={MODEL_DISPLAY_NAME_MAX_LENGTH} {...field('displayName')} />
        </label>
        <div className="grid gap-2">
          <label className="font-medium text-body" htmlFor={`${model?.id ?? 'new'}-kind`}>
            {m.admin_type()}
          </label>
          <Select
            value={draft.kind}
            disabled={disabled || Boolean(model)}
            onValueChange={(value) => {
              const kind = value as Kind
              // 新建时切换类型按模板配置重新预填计费方式
              setDraft((current) => ({
                ...current,
                kind,
                provider: kind === 'text' ? '' : (mediaProviders[0] ?? ''),
                // 备用必须与主模型同类型，换类型后原有选择全部失效
                fallbacks: [],
                ...pricingDraft(defaults[kind] as Record<string, unknown>),
              }))
            }}
          >
            <SelectTrigger
              id={`${model?.id ?? 'new'}-kind`}
              className="w-full"
              placeholder={m.admin_type()}
            />
            <SelectContent>
              <SelectItem index={0} value="text">
                {m.admin_text()}
              </SelectItem>
              <SelectItem index={1} value="image">
                {m.admin_image()}
              </SelectItem>
              <SelectItem index={2} value="video">
                {m.admin_video()}
              </SelectItem>
            </SelectContent>
          </Select>
        </div>
        {draft.kind === 'text' ? (
          <label
            className="grid gap-2 text-body font-medium"
            htmlFor={`${model?.id ?? 'new'}-provider`}
          >
            {m.admin_provider()} <Input required maxLength={64} {...field('provider')} />
          </label>
        ) : (
          <div className="grid gap-2">
            <label className="font-medium text-body" htmlFor={`${model?.id ?? 'new'}-provider`}>
              {m.admin_provider()}
            </label>
            <Select
              required
              disabled={disabled}
              // 值必须在选项里：已停用的服务商显示占位文字，而不是空白触发器
              value={mediaProviders.includes(draft.provider) ? draft.provider : ''}
              onValueChange={(provider) => set({ provider })}
            >
              <SelectTrigger
                id={`${model?.id ?? 'new'}-provider`}
                className="w-full"
                placeholder={m.admin_choose_a_provider()}
              />
              <SelectContent>
                {mediaProviders.map((provider, index) => (
                  <SelectItem key={provider} index={index} value={provider}>
                    {provider}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}
        <label
          className="grid gap-2 text-body font-medium"
          htmlFor={`${model?.id ?? 'new'}-providerModelId`}
        >
          {m.admin_provider_model_id()}{' '}
          <Input required maxLength={200} {...field('providerModelId')} />
        </label>
        <label className="grid gap-2 text-body font-medium" htmlFor={`${model?.id ?? 'new'}-tags`}>
          {m.admin_plan_tags_comma_separated()} <Input {...field('tags')} />
        </label>
        <label className="grid gap-2 text-body font-medium" htmlFor={`${model?.id ?? 'new'}-sort`}>
          {m.admin_sort()} <Input type="number" step="1" {...field('sort')} />
        </label>
        {/* 新建时选是否启用；编辑页只用底部「禁用 / 启用」按钮改状态（立即生效），不放第二个入口（设计师 2026-12-09） */}
        {!model && (
          <Switch
            checked={draft.enabled}
            disabled={disabled}
            label={m.admin_enabled()}
            onToggle={() => set({ enabled: !draft.enabled })}
          />
        )}
        {draft.kind === 'text' && (
          <Switch
            checked={draft.supportsTools}
            disabled={disabled}
            label={m.admin_supports_tool_calls()}
            onToggle={() => set({ supportsTools: !draft.supportsTools })}
          />
        )}
      </fieldset>
      <fieldset disabled={disabled} className="grid min-w-0 gap-3">
        <legend className="mb-3 font-medium">{m.admin_parameters()}</legend>
        <ParamsSchemaEditor
          label={m.admin_parameters_schema_json()}
          kind={draft.kind}
          provider={draft.provider}
          mediaProviders={mediaProviders}
          value={draft.paramsSchema}
          disabled={disabled}
          onChange={(paramsSchema) => set({ paramsSchema })}
          onTemplate={setMessage}
        />
      </fieldset>
      <FallbacksEditor
        idPrefix={model?.id ?? 'new'}
        kind={draft.kind}
        modelKey={draft.key.trim()}
        provider={draft.provider.trim()}
        paramsSchema={draft.paramsSchema}
        pricingMode={draft.mode}
        options={fallbackOptions}
        value={draft.fallbacks}
        disabled={disabled}
        onChange={(fallbacks) => set({ fallbacks })}
      />
      <fieldset disabled={disabled} className="grid gap-4 sm:grid-cols-2">
        <legend className="mb-3 font-medium">{m.admin_pricing()}</legend>
        <div className="grid gap-2">
          <label className="font-medium text-body" htmlFor={`${model?.id ?? 'new'}-mode`}>
            {m.admin_pricing_mode()}
          </label>
          <Select
            disabled={disabled}
            value={draft.mode}
            onValueChange={(mode) => set({ mode: mode as Mode })}
          >
            <SelectTrigger
              id={`${model?.id ?? 'new'}-mode`}
              className="w-full"
              placeholder={m.admin_pricing_mode()}
            />
            <SelectContent>
              <SelectItem index={0} value="per_call">
                {m.admin_per_call()}
              </SelectItem>
              <SelectItem index={1} value="token">
                {m.admin_per_token()}
              </SelectItem>
              <SelectItem index={2} value="per_unit">
                {m.admin_per_unit()}
              </SelectItem>
            </SelectContent>
          </Select>
        </div>
        {draft.mode === 'per_call' && (
          <>
            <label
              className="grid gap-2 text-body font-medium"
              htmlFor={`${model?.id ?? 'new'}-credits`}
            >
              {m.admin_credits_per_call()}{' '}
              <Input type="number" min="0" step="1" {...field('credits')} />
            </label>
            <div className="grid gap-2">
              <label className="font-medium text-body" htmlFor={`${model?.id ?? 'new'}-chargeOn`}>
                {m.admin_charge_on()}
              </label>
              <Select
                disabled={disabled}
                // 「默认」用占位值表示；未知的已存值同样落到「默认」显示
                value={
                  CHARGE_ON_VALUES.some((value) => value === draft.chargeOn)
                    ? draft.chargeOn
                    : DEFAULT_CHARGE_ON
                }
                onValueChange={(value) =>
                  set({ chargeOn: value === DEFAULT_CHARGE_ON ? '' : value })
                }
              >
                <SelectTrigger
                  id={`${model?.id ?? 'new'}-chargeOn`}
                  className="w-full"
                  placeholder={m.admin_default()}
                />
                <SelectContent>
                  <SelectItem index={0} value={DEFAULT_CHARGE_ON}>
                    {m.admin_default()}
                  </SelectItem>
                  <SelectItem index={1} value="any_output">
                    {m.admin_any_output()}
                  </SelectItem>
                  <SelectItem index={2} value="success">
                    {m.admin_success()}
                  </SelectItem>
                </SelectContent>
              </Select>
            </div>
            <label
              className="grid gap-2 text-body font-medium"
              htmlFor={`${model?.id ?? 'new'}-maxInputTokens`}
            >
              {m.admin_max_input_tokens()}{' '}
              <Input type="number" min="1" step="1" {...field('maxInputTokens')} />
            </label>
            <label
              className="grid gap-2 text-body font-medium"
              htmlFor={`${model?.id ?? 'new'}-maxOutputTokens`}
            >
              {m.admin_max_output_tokens()}{' '}
              <Input type="number" min="1" step="1" {...field('maxOutputTokens')} />
            </label>
          </>
        )}
        {draft.mode === 'token' && (
          <>
            <label
              className="grid gap-2 text-body font-medium"
              htmlFor={`${model?.id ?? 'new'}-inputPer1k`}
            >
              {m.admin_input_credits_1k()}{' '}
              <Input type="number" min="0" step="any" {...field('inputPer1k')} />
            </label>
            <label
              className="grid gap-2 text-body font-medium"
              htmlFor={`${model?.id ?? 'new'}-outputPer1k`}
            >
              {m.admin_output_credits_1k()}{' '}
              <Input type="number" min="0" step="any" {...field('outputPer1k')} />
            </label>
            <label
              className="grid gap-2 text-body font-medium"
              htmlFor={`${model?.id ?? 'new'}-minCharge`}
            >
              {m.admin_minimum_charge()}{' '}
              <Input type="number" min="0" step="1" {...field('minCharge')} />
            </label>
          </>
        )}
        {draft.mode === 'per_unit' && (
          <>
            <div className="grid gap-2">
              <label className="font-medium text-body" htmlFor={`${model?.id ?? 'new'}-unit`}>
                {m.admin_unit()}
              </label>
              <Select
                disabled={disabled}
                value={PRICING_UNITS.some((unit) => unit === draft.unit) ? draft.unit : ''}
                onValueChange={(unit) => set({ unit })}
              >
                <SelectTrigger
                  id={`${model?.id ?? 'new'}-unit`}
                  className="w-full"
                  placeholder={m.admin_unit()}
                />
                <SelectContent>
                  <SelectItem index={0} value="image">
                    {m.admin_image()}
                  </SelectItem>
                  <SelectItem index={1} value="second">
                    {m.admin_second()}
                  </SelectItem>
                </SelectContent>
              </Select>
            </div>
            <label
              className="grid gap-2 text-body font-medium"
              htmlFor={`${model?.id ?? 'new'}-perUnit`}
            >
              {m.admin_credits_per_unit()}{' '}
              <Input type="number" min="0" step="any" {...field('perUnit')} />
            </label>
          </>
        )}
        {draft.mode !== 'token' && (
          <label
            className="grid gap-2 text-body font-medium"
            htmlFor={`${model?.id ?? 'new'}-multipliers`}
          >
            {m.admin_multipliers_json_optional()}{' '}
            <Input placeholder='{"resolution":{"720p":1,"1080p":2}}' {...field('multipliers')} />
          </label>
        )}
      </fieldset>
      <div className="flex flex-wrap gap-3">
        <Button type="button" disabled={disabled} onClick={save}>
          {model ? m.admin_save_changes() : m.admin_create_model()}
        </Button>
        {model && (
          <Button
            type="button"
            variant="outline"
            disabled={disabled}
            onClick={() => {
              const enabled = !model.enabled
              // 只改启用状态、不保存表单其他改动：提示写明结果，不说「已保存」
              return act(
                () => setAdminModelEnabled({ data: { id: model.id, enabled } }),
                async () => {
                  // 表单里的「已启用」跟着改，否则之后保存其他字段会把状态改回去
                  set({ enabled })
                  setMessage(
                    enabled ? m.admin_model_enabled_status() : m.admin_model_disabled_status(),
                  )
                  await router.invalidate()
                },
              )
            }}
          >
            {model.enabled ? m.admin_disable() : m.admin_enable()}
          </Button>
        )}
      </div>
      {model && (
        // 与「模型」「参数」「定价」同样的分节标题，上方一条分隔线，不再套框
        <fieldset disabled={disabled} className="grid min-w-0 gap-3 border-t pt-6">
          <legend className="float-left mb-3 w-full font-medium">
            {m.admin_copy_saved_model()}
          </legend>
          <label className="grid gap-2 text-body font-medium" htmlFor={`${model?.id}-copy-key`}>
            {m.admin_copy_key()}{' '}
            <Input
              id={`${model?.id}-copy-key`}
              value={copyKey}
              maxLength={64}
              onChange={(event) => setCopyKey(event.target.value)}
            />
          </label>
          <ParamsSchemaEditor
            label={m.admin_copy_parameters_schema_json()}
            kind={model.kind}
            provider={model.provider}
            mediaProviders={mediaProviders}
            value={copyParamsSchema}
            disabled={disabled}
            onChange={setCopyParamsSchema}
            onTemplate={setMessage}
          />
          <Button type="button" variant="outline" className="w-fit" onClick={copy}>
            {m.admin_copy_model()}
          </Button>
          <p className="text-muted-foreground text-body">
            {m.admin_the_copy_is_disabled_until_you_enable_it()}
          </p>
        </fieldset>
      )}
      <p role="status" className="min-h-5 text-body">
        {ready ? message : m.admin_loading_editor()}
      </p>
    </article>
  )
}

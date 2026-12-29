import {
  MODEL_FALLBACK_INVALID,
  type ModelFallback,
  type ModelFallbackReport,
  type ModelInput,
  modelFallbackReport,
  modelValues,
  parseAcceptanceFault,
  readEnabledMediaProviders,
  validateModelFallbacks,
} from '@saas/ai'
import { getMediaProviders } from '@saas/config'
import { aiModel, type Database, dbSettingStore } from '@saas/db'
import { AppError, isPublicAppError } from '@saas/shared'
import { asc, desc, eq, inArray, type SQL } from 'drizzle-orm'
import { templateConfig } from '../../server/template-config.ts'
import type { AdminActionScope, AdminTransaction } from '../admin/action.ts'
import type { AdminListSearch } from '../admin/list.ts'
import { parseAdminParamsSchema } from './admin-model-params.ts'
import { assertModelProviderEnabled } from './admin-model-provider.ts'
import { adminModelKinds } from './admin-models.schema.ts'

type Json = string | number | boolean | null | Json[] | { [key: string]: Json }
type Model = typeof aiModel.$inferSelect
type ModelSettings = Pick<
  Model,
  'displayName' | 'enabled' | 'pricing' | 'paramsSchema' | 'fallbacks'
>
type ModelPatch = Partial<ModelSettings>
type ModelSaveInput = Omit<ModelInput, 'paramsSchema'> & {
  displayName?: string | null | undefined
  paramsSchema: string | null
  /** 有序备用模型；省略时保留现有链（新建为空）并按新配置重新校验。 */
  fallbacks?: unknown
}

interface ModelRuntimeCapabilities {
  readonly workersAiAvailable: boolean
  readonly aiFaultInjectionEnabled: boolean
}

/** 后台列表与编辑页共用的模型字段 */
const adminModelColumns = {
  id: aiModel.id,
  key: aiModel.key,
  displayName: aiModel.displayName,
  kind: aiModel.kind,
  provider: aiModel.provider,
  providerModelId: aiModel.providerModelId,
  pricing: aiModel.pricing,
  paramsSchema: aiModel.paramsSchema,
  tags: aiModel.minPlanFeatures,
  enabled: aiModel.enabled,
  supportsTools: aiModel.supportsTools,
  fallbacks: aiModel.fallbacks,
  sort: aiModel.sort,
}

function adminModelRow<T extends { pricing: unknown; paramsSchema: unknown }>({
  pricing,
  paramsSchema,
  ...row
}: T) {
  return {
    ...row,
    pricing: pricing as { [key: string]: Json },
    paramsSchema: paramsSchema as { [key: string]: Json } | null,
  }
}

export async function listAdminModels(
  db: Database,
  { offset, limit, kind, order }: AdminListSearch<'kind' | 'order'> & { limit: number },
) {
  const ordering =
    order === 'key'
      ? [asc(aiModel.key)]
      : order === 'key_desc'
        ? [desc(aiModel.key)]
        : order === 'sort_desc'
          ? [desc(aiModel.sort), asc(aiModel.key)]
          : [asc(aiModel.sort), asc(aiModel.key)]
  const selectedKind = adminModelKinds.find((value) => value === kind)
  const rows = await db
    .select(adminModelColumns)
    .from(aiModel)
    .where(selectedKind ? eq(aiModel.kind, selectedKind) : undefined)
    .orderBy(...ordering)
    .offset(offset)
    .limit(limit + 1)
  return {
    hasMore: rows.length > limit,
    models: rows.slice(0, limit).map(adminModelRow),
  }
}

/** 后台模型编辑页：按 id 读取一个模型，不存在时抛 NOT_FOUND（路由转为 404） */
export async function readAdminModel(db: Database, id: string) {
  const [row] = await db.select(adminModelColumns).from(aiModel).where(eq(aiModel.id, id))
  if (!row) throw new AppError('NOT_FOUND', 'Model not found', { status: 404 })
  return adminModelRow(row)
}

/** 备用模型下拉的候选上限；模型目录通常只有几十个。 */
const FALLBACK_OPTION_LIMIT = 500

/** 备用模型下拉需要全部模型（不受列表分页影响），只取筛选所需字段。 */
export async function listAdminFallbackOptions(db: Database) {
  const rows = await db
    .select({
      key: aiModel.key,
      displayName: aiModel.displayName,
      kind: aiModel.kind,
      provider: aiModel.provider,
      enabled: aiModel.enabled,
      // 后台按主模型草稿实时计算兼容性报告（与保存校验同一函数）
      paramsSchema: aiModel.paramsSchema,
    })
    .from(aiModel)
    .orderBy(asc(aiModel.kind), asc(aiModel.sort), asc(aiModel.key))
    .limit(FALLBACK_OPTION_LIMIT)
  return rows.map((row) => ({
    ...row,
    paramsSchema: row.paramsSchema as { [key: string]: Json } | null,
  }))
}

/** 与 Admin MCP 共用 @saas/ai 的保存校验；省略时沿用现有链，改了参数或服务商也要重新校验。 */
function fallbacksFor(
  tx: AdminTransaction,
  primary: Pick<Model, 'key' | 'kind' | 'provider' | 'supportsTools' | 'paramsSchema' | 'pricing'>,
  value: unknown,
  existing: readonly ModelFallback[] | undefined,
) {
  return validateModelFallbacks(tx, primary, value === undefined ? (existing ?? []) : value)
}

function assertAdminFaultConfig(
  model: Parameters<typeof parseAcceptanceFault>[0],
  capabilities: ModelRuntimeCapabilities,
) {
  const fault = parseAcceptanceFault(model)
  if (fault && !capabilities.aiFaultInjectionEnabled) {
    throw new AppError(
      'AI_FAULT_INJECTION_DISABLED',
      'Acceptance fault models require staging fault injection to be enabled.',
      { status: 400 },
    )
  }
  return fault
}

/** 后台可选与可保存的媒体服务商：运行时设置 ai.mediaProviders，未设置时沿用模板配置（D9）。 */
export function readAdminMediaProviders(db: Database | AdminTransaction) {
  return readEnabledMediaProviders(
    { store: dbSettingStore(db as Database) },
    getMediaProviders(templateConfig),
  )
}

async function assertProvider(
  tx: AdminTransaction,
  model: Pick<Model, 'provider' | 'kind'>,
  { workersAiAvailable }: ModelRuntimeCapabilities,
) {
  // 文本模型不受媒体启用列表约束，免去一次设置读取。
  const mediaProviders = model.kind === 'text' ? [] : await readAdminMediaProviders(tx)
  assertModelProviderEnabled(model.kind, model.provider, mediaProviders, workersAiAvailable)
}

async function validatedModelValues(
  tx: AdminTransaction,
  input: ModelSaveInput,
  capabilities: ModelRuntimeCapabilities,
) {
  await assertProvider(tx, input, capabilities)
  const paramsSchema =
    input.paramsSchema === null ? null : parseAdminParamsSchema(input.kind, input.paramsSchema)
  assertAdminFaultConfig({ ...input, paramsSchema }, capabilities)
  return { ...modelValues({ ...input, paramsSchema }), paramsSchema }
}

async function validateEnabled(
  tx: AdminTransaction,
  model: Model,
  enabled: boolean,
  capabilities: ModelRuntimeCapabilities,
) {
  // 停用不受配置校验限制，确保遗留模型可清理。
  if (!enabled) return
  const fault = assertAdminFaultConfig(model, capabilities)
  if (fault || (model.provider === 'workers-ai' && !capabilities.workersAiAvailable)) {
    await assertProvider(tx, model, capabilities)
  }
}

function modelNotFound() {
  return new AppError('NOT_FOUND', 'Model not found', { status: 404 })
}

async function readModel(tx: AdminTransaction, where: SQL, lock: 'update' | 'share' | null) {
  const query = tx.select().from(aiModel).where(where)
  const [model] = lock ? await query.for(lock) : await query
  if (!model) throw modelNotFound()
  return model
}

/** 只记录 JSON 摘要，避免把 prompt 等参数默认值全文写入审计。 */
async function schemaHash(schema: Record<string, unknown> | null): Promise<string | null> {
  if (schema === null) return null
  const bytes = new TextEncoder().encode(JSON.stringify(schema))
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

function modelChanges(
  before: ModelSettings | undefined,
  after: ModelSettings,
  fields: ModelPatch = after,
) {
  return {
    ...(fields.displayName !== undefined && {
      displayName: { before: before?.displayName ?? null, after: after.displayName },
    }),
    ...(fields.enabled !== undefined && {
      enabled: { before: before?.enabled ?? null, after: after.enabled },
    }),
    ...(fields.pricing !== undefined && {
      pricing: { before: before?.pricing ?? null, after: after.pricing },
    }),
    ...(fields.paramsSchema !== undefined && {
      paramsSchema: { before: before?.paramsSchema ?? null, after: after.paramsSchema },
    }),
    ...(fields.fallbacks !== undefined && {
      fallbacks: { before: before?.fallbacks ?? null, after: after.fallbacks },
    }),
  }
}

async function paramsSchemaHashes(before: Model | undefined, after: Model) {
  return {
    before: await schemaHash(before?.paramsSchema ?? null),
    after: await schemaHash(after.paramsSchema),
  }
}

async function auditSavedModel(
  audit: AdminActionScope['audit'],
  before: Model | undefined,
  saved: Model,
  fields?: ModelPatch,
) {
  const paramsSchema = await paramsSchemaHashes(before, saved)
  const changes = modelChanges(before, saved, fields)
  await audit({
    action: before ? 'ai.model_updated' : 'ai.model_created',
    targetType: 'ai_model',
    targetId: saved.id,
    meta: {
      key: saved.key,
      kind: saved.kind,
      pricing: saved.pricing,
      oldPricing: before?.pricing ?? null,
      newPricing: saved.pricing,
      enabled: saved.enabled,
      supportsTools: { before: before?.supportsTools ?? null, after: saved.supportsTools },
      paramsSchema,
      changes: { ...changes, ...(changes.paramsSchema && { paramsSchema }) },
    },
  })
}

async function auditModelEnabled(audit: AdminActionScope['audit'], before: Model, saved: Model) {
  await audit({
    action: saved.enabled ? 'ai.model_enabled' : 'ai.model_disabled',
    targetType: 'ai_model',
    targetId: saved.id,
    meta: { key: saved.key, changes: modelChanges(before, saved, { enabled: saved.enabled }) },
  })
}

async function updateModel(tx: AdminTransaction, id: string, values: ModelPatch) {
  const [saved] = await tx.update(aiModel).set(values).where(eq(aiModel.id, id)).returning()
  if (!saved) throw modelNotFound()
  return saved
}

export async function saveAdminModelRecord(
  { tx, audit }: AdminActionScope,
  input: ModelSaveInput & { id?: string | undefined },
  capabilities: ModelRuntimeCapabilities,
) {
  const validated = await validatedModelValues(tx, input, capabilities)
  // 锁住旧行，保证并发编辑时审计中的旧值是本次实际覆盖的值。
  const before = input.id ? await readModel(tx, eq(aiModel.id, input.id), 'update') : undefined
  const values = {
    ...validated,
    displayName: input.displayName === undefined ? undefined : input.displayName || null,
    fallbacks: (
      await fallbacksFor(
        tx,
        { ...validated, supportsTools: validated.supportsTools ?? false },
        input.fallbacks,
        before?.fallbacks,
      )
    ).fallbacks,
  }
  const [saved] = input.id
    ? await tx.update(aiModel).set(values).where(eq(aiModel.id, input.id)).returning()
    : await tx.insert(aiModel).values(values).returning()
  if (!saved) throw modelNotFound()
  await auditSavedModel(audit, before, saved)
  return saved.id
}

export async function setAdminModelRecordEnabled(
  { tx, audit }: AdminActionScope,
  input: { id: string; enabled: boolean },
  capabilities: ModelRuntimeCapabilities,
) {
  const before = await readModel(tx, eq(aiModel.id, input.id), 'update')
  await validateEnabled(tx, before, input.enabled, capabilities)
  const saved = await updateModel(tx, input.id, { enabled: input.enabled })
  await auditModelEnabled(audit, before, saved)
  return saved.id
}

interface ModelUpdateInput {
  readonly key: string
  readonly displayName?: string | null | undefined
  readonly enabled?: boolean | undefined
  readonly pricing?: unknown
  readonly paramsSchema?: string | undefined
  readonly fallbacks?: unknown
}

/** 更新现有模型的运行时配置。调用方负责在已校验的管理员事务中执行。 */
export async function updateAdminModelByKey(
  { tx, audit }: AdminActionScope,
  input: ModelUpdateInput,
  capabilities: ModelRuntimeCapabilities,
  dryRun: boolean,
) {
  const before = await readModel(tx, eq(aiModel.key, input.key), dryRun ? null : 'update')
  const values: ModelPatch = {}
  if (input.displayName !== undefined) values.displayName = input.displayName || null
  if (input.pricing !== undefined || input.paramsSchema !== undefined) {
    const validated = await validatedModelValues(
      tx,
      {
        ...before,
        tags: before.minPlanFeatures,
        enabled: input.enabled ?? before.enabled,
        pricing: input.pricing === undefined ? before.pricing : input.pricing,
        paramsSchema:
          input.paramsSchema ??
          (before.paramsSchema === null ? null : JSON.stringify(before.paramsSchema)),
      },
      capabilities,
    )
    if (input.pricing !== undefined) values.pricing = validated.pricing
    if (input.paramsSchema !== undefined) values.paramsSchema = validated.paramsSchema
  } else if (input.enabled !== undefined) {
    await validateEnabled(tx, before, input.enabled, capabilities)
  }
  if (input.enabled !== undefined) values.enabled = input.enabled
  // 定价也参与备用校验：按秒计费的主模型须有可换算的时长字段
  let fallbackReports: ModelFallbackReport[] | undefined
  if (
    input.fallbacks !== undefined ||
    values.paramsSchema !== undefined ||
    values.pricing !== undefined
  ) {
    const checked = await fallbacksFor(
      tx,
      {
        ...before,
        paramsSchema: values.paramsSchema ?? before.paramsSchema,
        pricing: values.pricing ?? before.pricing,
      },
      input.fallbacks,
      before.fallbacks,
    )
    if (input.fallbacks !== undefined) values.fallbacks = checked.fallbacks
    fallbackReports = checked.reports
  }
  const after = dryRun ? { ...before, ...values } : await updateModel(tx, before.id, values)
  if (!dryRun) {
    if (
      values.enabled !== undefined &&
      values.displayName === undefined &&
      values.pricing === undefined &&
      values.paramsSchema === undefined &&
      values.fallbacks === undefined
    ) {
      await auditModelEnabled(audit, before, after)
    } else {
      await auditSavedModel(audit, before, after, values)
    }
  }
  return {
    id: before.id,
    key: before.key,
    changes: modelChanges(before, after, values),
    ...(fallbackReports && { fallbackReports }),
    dryRun,
  }
}

/** 已保存备用的报告不抛错：被引用模型后来改了 schema 时，错误也以报告形式返回。 */
function savedFallbackReport(
  primary: Model,
  fallback: Model | undefined,
  { modelKey, paramMap }: ModelFallback,
): ModelFallbackReport {
  const empty = { modelKey, errors: [], unsupportedValues: [], droppedFields: [], converted: [] }
  if (!fallback)
    return {
      ...empty,
      errors: [{ field: 'modelKey', reason: 'the fallback model does not exist' }],
    }
  if (primary.kind === 'text' || fallback.kind !== primary.kind) return empty
  try {
    return modelFallbackReport({ ...primary, kind: primary.kind }, fallback, paramMap)
  } catch (error) {
    if (isPublicAppError(error) && error.code === MODEL_FALLBACK_INVALID)
      return { ...empty, errors: [{ field: 'paramsSchema', reason: error.message }] }
    throw error
  }
}

/** 读取单个模型及其每个备用的兼容性报告（Admin MCP models.get）。 */
export async function getAdminModelByKey(db: Database, key: string) {
  const [model] = await db.select().from(aiModel).where(eq(aiModel.key, key))
  if (!model) throw new AppError('MODEL_NOT_FOUND', 'Model not found', { status: 404 })
  const keys = model.fallbacks.map(({ modelKey }) => modelKey)
  const rows = keys.length ? await db.select().from(aiModel).where(inArray(aiModel.key, keys)) : []
  const byKey = new Map(rows.map((row) => [row.key, row]))
  return {
    id: model.id,
    key: model.key,
    displayName: model.displayName,
    kind: model.kind,
    provider: model.provider,
    providerModelId: model.providerModelId,
    enabled: model.enabled,
    supportsTools: model.supportsTools,
    tags: model.minPlanFeatures,
    sort: model.sort,
    pricing: model.pricing as { [key: string]: Json },
    paramsSchema: model.paramsSchema as { [key: string]: Json } | null,
    fallbacks: model.fallbacks,
    fallbackReports: model.fallbacks.map((entry) =>
      savedFallbackReport(model, byKey.get(entry.modelKey), entry),
    ),
  }
}

/** 复制已保存的模型，包括媒体参数；副本先停用，审核后再启用。 */
export async function copyAdminModelRecord(
  { tx, audit }: AdminActionScope,
  input: { id: string; key: string; paramsSchema: string },
  capabilities: ModelRuntimeCapabilities,
) {
  const source = await readModel(tx, eq(aiModel.id, input.id), 'share')
  await assertProvider(tx, source, capabilities)
  const sourceFault = assertAdminFaultConfig(source, capabilities)
  const paramsSchema = parseAdminParamsSchema(source.kind, input.paramsSchema)
  const copiedFault = assertAdminFaultConfig(
    { ...source, key: input.key, paramsSchema },
    capabilities,
  )
  // 同时删除前缀与扩展会各自成为合法普通模型，因此还需保护来源故障属性。
  if (sourceFault && !copiedFault) {
    throw new AppError(
      'ACCEPTANCE_FAULT_INVALID',
      'Acceptance fault copies must retain fault model configuration.',
      { status: 400 },
    )
  }
  const values = modelValues({
    ...source,
    key: input.key,
    paramsSchema,
    tags: source.minPlanFeatures,
    enabled: false,
  })
  const [saved] = await tx
    .insert(aiModel)
    .values({ ...values, displayName: source.displayName, paramsSchema })
    .returning()
  if (!saved) throw modelNotFound()
  const hashes = await paramsSchemaHashes(source, saved)
  await audit({
    action: 'ai.model_copied',
    targetType: 'ai_model',
    targetId: saved.id,
    meta: {
      sourceId: source.id,
      sourceKey: source.key,
      key: saved.key,
      pricing: saved.pricing,
      enabled: saved.enabled,
      supportsTools: saved.supportsTools,
      paramsSchema: hashes,
      changes: {
        ...modelChanges(undefined, saved),
        paramsSchema: { before: null, after: hashes.after },
      },
    },
  })
  return saved.id
}

import {
  invalidateModelCache,
  MAX_MODEL_FALLBACKS,
  MODEL_FALLBACK_INVALID,
  PricingError,
} from '@saas/ai'
import { aiModel } from '@saas/db'
import { AppError } from '@saas/shared'
import type { AdminActionScope } from '@web/features/admin/action.ts'
import {
  ConfirmationFailedError,
  fingerprint,
  STALE_TARGET,
} from '@web/features/admin/confirmations/service.ts'
import { ADMIN_MAX_OFFSET, ADMIN_PAGE_SIZE } from '@web/features/admin/list.ts'
import {
  adminModelDisplayName,
  adminModelFallbacks,
  adminModelKey,
  adminModelKinds,
  MODEL_DISPLAY_NAME_MAX_LENGTH,
} from '@web/features/ai/admin-models.schema.ts'
import {
  getAdminModelByKey,
  listAdminModels,
  updateAdminModelByKey,
} from '@web/features/ai/admin-models.ts'
import { requireFeature } from '@web/server/feature-gates.ts'
import { eq } from 'drizzle-orm'
import { z } from 'zod'
import { defineAdminTool, dryRunDescription, pagingDescriptions, toolResult } from './define.ts'

const list = defineAdminTool({
  name: 'models.list',
  scope: 'admin:read',
  description:
    'List AI models with their display names, status, parameters, pricing, and ordered fallback models.',
  input: z.strictObject({
    offset: z.number().int().min(0).max(ADMIN_MAX_OFFSET).default(0),
    limit: z.number().int().min(1).max(ADMIN_PAGE_SIZE).default(ADMIN_PAGE_SIZE),
    kind: z.enum(adminModelKinds).optional(),
    order: z.enum(['sort', 'sort_desc', 'key', 'key_desc']).optional(),
  }),
  params: {
    ...pagingDescriptions,
    kind: 'Filter by model kind (text, image, or video).',
    order:
      'Sort by configured order (sort or sort_desc) or by model key (key or key_desc). Defaults to sort.',
  },
  async run({ db }, { kind, order, ...paging }) {
    requireFeature('billing')
    return toolResult(
      await listAdminModels(db, { ...paging, ...(kind && { kind }), ...(order && { order }) }),
    )
  },
})

const REPORT_DESCRIPTION =
  'Each fallback report has errors (blocking: prompt cannot be passed, image count or duration cannot be matched in standard units, or a required fallback field has no source or default), unsupportedValues (primary parameter values that make requests skip this fallback), droppedFields (primary-only parameters not sent to the fallback), and converted (parameters translated through standard media parameters).'

const get = defineAdminTool({
  name: 'models.get',
  scope: 'admin:read',
  description: `Read one AI model by key, including its ordered fallbacks and a compatibility report per fallback. ${REPORT_DESCRIPTION}`,
  input: z.strictObject({ key: adminModelKey }),
  params: { key: 'Existing model key from models.list.' },
  async run({ db }, { key }) {
    requireFeature('billing')
    return toolResult(await getAdminModelByKey(db, key))
  },
})

interface ModelUpdate {
  readonly key: string
  readonly displayName?: string | null | undefined
  readonly enabled?: boolean | undefined
  readonly pricing?: Record<string, unknown> | undefined
  readonly paramsSchema?: Record<string, unknown> | undefined
  readonly fallbacks?: readonly FallbackInput[] | undefined
}

type FallbackInput = { modelKey: string; paramMap?: Record<string, string> | undefined }

/** 复用后台模型保存的校验；对外只暴露稳定的错误码与固定消息 */
async function applyModelUpdate(
  scope: AdminActionScope,
  capabilities: { workersAiAvailable: boolean; aiFaultInjectionEnabled: boolean },
  { key, displayName, enabled, pricing, paramsSchema, fallbacks }: ModelUpdate,
  dryRun: boolean,
) {
  try {
    return await updateAdminModelByKey(
      scope,
      {
        key,
        displayName,
        enabled,
        pricing,
        paramsSchema: paramsSchema === undefined ? undefined : JSON.stringify(paramsSchema),
        fallbacks,
      },
      capabilities,
      dryRun,
    )
  } catch (error) {
    if (error instanceof PricingError) {
      throw new AppError(error.code, 'Invalid model pricing', { status: 400 })
    }
    if (error instanceof AppError && error.code === 'ACCEPTANCE_FAULT_INVALID') {
      throw new AppError(error.code, 'Invalid model configuration', { status: 400 })
    }
    // 备用链错误只含模型 key 与参数名，保留原因便于调用方修正（与后台表单一致）。
    if (error instanceof AppError && error.code === MODEL_FALLBACK_INVALID) throw error
    if (error instanceof AppError && error.expose && error.status < 500) {
      throw new AppError(error.code, 'Model update failed', { status: error.status })
    }
    throw error
  }
}

/** 写入显示名或备用链时才纳入快照，保留已生成的确认记录。 */
async function modelSnapshot(
  scope: Pick<AdminActionScope, 'tx'>,
  { key, displayName, fallbacks }: ModelUpdate,
  lock: boolean,
) {
  const query = scope.tx
    .select({
      id: aiModel.id,
      enabled: aiModel.enabled,
      pricing: aiModel.pricing,
      paramsSchema: aiModel.paramsSchema,
      ...(displayName !== undefined && { displayName: aiModel.displayName }),
      ...(fallbacks !== undefined && { fallbacks: aiModel.fallbacks }),
    })
    .from(aiModel)
    .where(eq(aiModel.key, key))
  const [model] = lock ? await query.for('update') : await query
  if (!model) throw new AppError('MODEL_NOT_FOUND', 'Model not found', { status: 404 })
  const { id, ...state } = model
  return { id, fingerprint: await fingerprint(state) }
}

const modelPayload = z.object({
  key: z.string(),
  displayName: adminModelDisplayName.optional(),
  enabled: z.boolean().optional(),
  pricing: z.record(z.string(), z.unknown()).optional(),
  paramsSchema: z.record(z.string(), z.unknown()).optional(),
  fallbacks: adminModelFallbacks.optional(),
  snapshot: z.string(),
})

const update = defineAdminTool({
  name: 'models.update',
  scope: 'admin:write',
  description: `Update an existing model by key. Supply displayName, enabled, pricing, paramsSchema, or fallbacks. When fallbacks are validated (fallbacks, paramsSchema, or pricing changed), the result includes fallbackReports, also with dryRun. ${REPORT_DESCRIPTION}`,
  input: z
    .strictObject({
      key: adminModelKey,
      displayName: adminModelDisplayName.optional(),
      enabled: z.boolean().optional(),
      pricing: z.record(z.string(), z.unknown()).optional(),
      paramsSchema: z.record(z.string(), z.unknown()).optional(),
      fallbacks: adminModelFallbacks.optional(),
      dryRun: z.boolean().optional(),
    })
    .refine(
      ({ displayName, enabled, pricing, paramsSchema, fallbacks }) =>
        displayName !== undefined ||
        enabled !== undefined ||
        pricing !== undefined ||
        paramsSchema !== undefined ||
        fallbacks !== undefined,
      'Supply at least one of displayName, enabled, pricing, paramsSchema, or fallbacks.',
    ),
  params: {
    key: 'Existing model key from models.list.',
    displayName: `Display name, up to ${MODEL_DISPLAY_NAME_MAX_LENGTH} characters. Use null or an empty string to clear it. Omit to retain the existing name.`,
    enabled: 'Set to true to enable the model or false to disable it.',
    pricing: 'Complete replacement pricing object for this model.',
    paramsSchema:
      'Complete replacement parameter schema as a JSON object. Existing fallbacks are re-validated against it.',
    fallbacks: `Complete replacement ordered list of up to ${MAX_MODEL_FALLBACKS} fallback models, each { modelKey, paramMap? }. A fallback must be another registered model of the same kind on a provider different from the primary and the other fallbacks; for text models with tool calls it must also support tool calls. Media parameters declared with x-standard are translated through standard media parameters (aspect ratio, duration in seconds, image count, ...); paramMap (media models only) renames other primary parameters to fallback parameters, e.g. { "image_size": "size" }, and standard declarations take precedence over it. Saving is rejected with MODEL_FALLBACK_INVALID only when the report has errors; values the fallback cannot express and dropped primary-only parameters are reported but allowed. Use [] to clear.`,
    dryRun: dryRunDescription,
  },
  adminAction: ({ key, pricing }) => ({ name: 'ai.model_save', input: { key, pricing } }),
  async run(ctx, { dryRun: _dryRun, ...input }) {
    requireFeature('billing')
    const result = await applyModelUpdate(ctx, ctx, input, ctx.dryRun)
    ctx.afterCommit(() => invalidateModelCache(ctx.cache))
    return toolResult(result)
  },
  // 只有改动定价时才走确认（ai.model_save 的判定）。
  async confirm(ctx, { dryRun: _dryRun, ...input }) {
    requireFeature('billing')
    const preview = await applyModelUpdate(ctx, ctx, input, true)
    const { id, fingerprint: snapshot } = await modelSnapshot(ctx, input, false)
    return {
      summary: `Update model ${input.key}: ${Object.keys(preview.changes).join(', ')}`,
      display: { kind: 'model', id, key: input.key, changes: preview.changes },
      payload: { ...input, snapshot },
    }
  },
  execute: (env) => ({
    kind: 'transaction',
    async run(scope, { record }) {
      requireFeature('billing')
      const { snapshot, ...input } = modelPayload.parse(record.payload)
      if ((await modelSnapshot(scope, input, true)).fingerprint !== snapshot)
        throw new ConfirmationFailedError(STALE_TARGET, 'The model changed after the request')
      const { changes } = await applyModelUpdate(scope, env, input, false)
      return { key: input.key, changes }
    },
    afterCommit: () => invalidateModelCache(env.cache),
  }),
})

export const modelTools = [list, get, update] as const

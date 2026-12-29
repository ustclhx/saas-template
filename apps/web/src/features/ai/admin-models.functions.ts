import { defaultPricing, invalidateModelCache, PricingError } from '@saas/ai'
import { isAiFaultInjectionEnabled } from '@saas/config'
import { isPublicAppError } from '@saas/shared'
import { createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import { withBilling } from '../../server/feature-gates.ts'
import { getWebRuntime } from '../../server/runtime.ts'
import { templateConfig } from '../../server/template-config.ts'
import { withAdminAction } from '../admin/action.server.ts'
import { adminMiddleware } from '../admin/admin.functions.ts'
import { ADMIN_MAX_OFFSET, ADMIN_PAGE_SIZE, adminListSearch } from '../admin/list.ts'
import { adminRecordOr404 } from '../admin/record.ts'
import { rethrowStepUpRequired } from '../admin/step-up/client.ts'
import { availableMediaProviders } from './admin-model-provider.ts'
import { adminModelInput, adminModelKey, adminModelKinds } from './admin-models.schema.ts'
import {
  copyAdminModelRecord,
  listAdminFallbackOptions,
  listAdminModels,
  readAdminMediaProviders,
  readAdminModel,
  saveAdminModelRecord,
  setAdminModelRecordEnabled,
} from './admin-models.ts'

function modelRuntimeCapabilities() {
  const ai = getWebRuntime().ai
  return {
    workersAiAvailable: ai?.available === true && ai.value.workersAi.available,
    aiFaultInjectionEnabled: isAiFaultInjectionEnabled(
      ai?.available === true ? ai.value.config : {},
    ),
  }
}

/** 可序列化的错误原因：后台按 reason（与 field）显示后台语言的文案 */
type ErrorDetails = { reason?: string; field?: string }

type Result =
  | { ok: true; id: string }
  | { ok: false; error: string; message?: string; details?: ErrorDetails }

/** 违反唯一约束（重复的模型 key）：postgres.js 的错误经 drizzle 包装后在 cause 中 */
function isUniqueViolation(error: unknown): boolean {
  const cause = (error as { cause?: { code?: string } }).cause
  return cause?.code === '23505'
}

function errorDetails(details: Record<string, unknown>): ErrorDetails {
  return {
    ...(typeof details.reason === 'string' ? { reason: details.reason } : {}),
    ...(typeof details.field === 'string' ? { field: details.field } : {}),
  }
}

async function safe(action: () => Promise<string>): Promise<Result> {
  try {
    const id = await action()
    await invalidateModelCache(getWebRuntime().cache)
    return { ok: true, id }
  } catch (error) {
    rethrowStepUpRequired(error)
    if (error instanceof PricingError) return { ok: false, error: error.code }
    if (isPublicAppError(error))
      return {
        ok: false,
        error: error.code,
        message: error.message,
        // 后台按原因码显示后台语言的文案（如参数结构错误）
        ...(error.publicDetails ? { details: errorDetails(error.publicDetails) } : {}),
      }
    if (isUniqueViolation(error)) return { ok: false, error: 'MODEL_KEY_TAKEN' }
    throw error
  }
}

export const getAdminModels = createServerFn({ method: 'GET' })
  .middleware([withBilling, adminMiddleware])
  .inputValidator(
    z.object({
      offset: z.number().int().min(0).max(ADMIN_MAX_OFFSET),
      kind: z.string().max(200).optional(),
      order: z.string().max(200).optional(),
    }),
  )
  .handler(({ context, data }) =>
    listAdminModels(context.db, {
      ...adminListSearch(['kind', 'order'])(data),
      limit: ADMIN_PAGE_SIZE,
    }),
  )

/** 新建（不传 id）与编辑页的表单数据；id 不是 UUID 或模型不存在时路由 404 */
export const getAdminModelForm = createServerFn({ method: 'GET' })
  .middleware([withBilling, adminMiddleware])
  // id 不限长度：非法值统一由 adminRecordOr404 转成 404，不在参数校验里报 500
  .inputValidator(z.object({ id: z.string().optional() }))
  .handler(async ({ context, data }) => {
    const [model, fallbackOptions, enabledMediaProviders] = await Promise.all([
      data.id === undefined
        ? null
        : adminRecordOr404(data.id, (id) => readAdminModel(context.db, id)),
      listAdminFallbackOptions(context.db),
      readAdminMediaProviders(context.db),
    ])
    const modes = templateConfig.ai.defaultPricingMode
    return {
      model,
      fallbackOptions,
      mediaProviders: availableMediaProviders(
        enabledMediaProviders,
        modelRuntimeCapabilities().workersAiAvailable,
      ),
      defaults: Object.fromEntries(
        adminModelKinds.map((kind) => [kind, defaultPricing(kind, modes)]),
      ),
    }
  })

export const saveAdminModel = createServerFn({ method: 'POST' })
  .middleware([withBilling, adminMiddleware])
  .inputValidator(adminModelInput.extend({ id: z.uuid().optional() }))
  .handler(({ context, data }) =>
    safe(() =>
      withAdminAction(
        context,
        { name: 'ai.model_save', input: { id: data.id, pricing: data.pricing } },
        (scope) => saveAdminModelRecord(scope, data, modelRuntimeCapabilities()),
      ),
    ),
  )

export const setAdminModelEnabled = createServerFn({ method: 'POST' })
  .middleware([withBilling, adminMiddleware])
  .inputValidator(z.object({ id: z.uuid(), enabled: z.boolean() }))
  .handler(({ context, data }) =>
    safe(() =>
      withAdminAction(context, 'ai.model_toggle', (scope) =>
        setAdminModelRecordEnabled(scope, data, modelRuntimeCapabilities()),
      ),
    ),
  )

export const copyAdminModel = createServerFn({ method: 'POST' })
  .middleware([withBilling, adminMiddleware])
  .inputValidator(z.object({ id: z.uuid(), key: adminModelKey, paramsSchema: z.string() }))
  .handler(({ context, data }) =>
    safe(() =>
      withAdminAction(context, 'ai.model_copy', (scope) =>
        copyAdminModelRecord(scope, data, modelRuntimeCapabilities()),
      ),
    ),
  )

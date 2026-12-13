import { AppError } from '@saas/shared'
import { createServerFn } from '@tanstack/react-start'
import { withBilling } from '../../server/feature-gates.ts'
import { getWebRuntime } from '../../server/runtime.ts'
import { withAdminAction } from '../admin/action.server.ts'
import { adminMiddleware } from '../admin/admin.functions.ts'
import { rethrowStepUpRequired } from '../admin/step-up/client.ts'
import { pricingCache } from '../marketing/pricing-cache.server.ts'
import { readPricingCatalog } from '../marketing/pricing-read.ts'
import { listAdminPlans, updateAdminPlanModels } from './admin-plans.ts'
import { adminPlanModelsInput, adminPlansListInput } from './admin-plans-input.ts'

export const getAdminPlans = createServerFn({ method: 'GET' })
  .middleware([withBilling, adminMiddleware])
  .inputValidator(adminPlansListInput)
  .handler(({ context, data }) => listAdminPlans(context.db, data))

export const saveAdminPlanModels = createServerFn({ method: 'POST' })
  .middleware([withBilling, adminMiddleware])
  .inputValidator(adminPlanModelsInput)
  .handler(async ({ context, data }) => {
    try {
      const id = await withAdminAction(context, 'admin.plan.models.update', (scope) =>
        updateAdminPlanModels(scope, data),
      )
      // 事务提交后从业务库重读，避免公开查询缓存返回修改前的权限。
      await pricingCache.refresh(
        getWebRuntime().cache,
        () => readPricingCatalog(context.db),
        'admin',
      )
      return { ok: true as const, id }
    } catch (error) {
      rethrowStepUpRequired(error)
      if (error instanceof AppError) return { ok: false as const, error: error.message }
      throw error
    }
  })

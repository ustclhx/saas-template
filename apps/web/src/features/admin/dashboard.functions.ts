import { resolveRequestSite } from '@saas/auth'
import { createServerFn } from '@tanstack/react-start'
import { getRequest } from '@tanstack/react-start/server'
import { templateConfig } from '../../server/template-config.ts'
import { adminMiddleware } from './admin.functions.ts'
import {
  type AdminPendingItem,
  dashboardBySiteInputSchema,
  dashboardInputSchema,
  readAdminDashboard,
  readAdminDashboardBySite,
  readAdminPending,
} from './dashboard.server.ts'

// 插件声明的 search 是列表页的筛选参数，按可序列化类型交给页面。
function pendingRow({ search, ...item }: AdminPendingItem) {
  return {
    ...item,
    ...(search && { search: search as Record<string, string | number | boolean> }),
  }
}

export const getAdminDashboard = createServerFn({ method: 'GET' })
  .middleware([adminMiddleware])
  .validator(dashboardInputSchema)
  .handler(({ context, data }) => readAdminDashboard(context.db, data))

export const getAdminDashboardBySite = createServerFn({ method: 'GET' })
  .middleware([adminMiddleware])
  .validator(dashboardBySiteInputSchema)
  .handler(async ({ context, data }) => {
    const batch = await readAdminDashboardBySite(context.db, data)
    return {
      ...batch,
      hostSite: resolveRequestSite(templateConfig, getRequest()),
      sites: batch.sites.map((site) => ({ ...site, pending: site.pending.map(pendingRow) })),
      deploymentPending: batch.deploymentPending.map(pendingRow),
      unassignedPending: batch.unassignedPending.map(pendingRow),
    }
  })

export const getAdminPending = createServerFn({ method: 'GET' })
  .middleware([adminMiddleware])
  .handler(async ({ context }) => (await readAdminPending(context.db)).map(pendingRow))

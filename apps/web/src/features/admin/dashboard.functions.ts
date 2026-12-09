import { createServerFn } from '@tanstack/react-start'
import { adminMiddleware } from './admin.functions.ts'
import { dashboardInputSchema, readAdminDashboard, readAdminPending } from './dashboard.server.ts'

// 后台概况页的两个读取：指标与待处理分开取，一个失败另一个照常显示（admin-charts-console 4.1）
export const getAdminDashboard = createServerFn({ method: 'GET' })
  .middleware([adminMiddleware])
  .validator(dashboardInputSchema)
  .handler(({ context, data }) => readAdminDashboard(context.db, data))

export const getAdminPending = createServerFn({ method: 'GET' })
  .middleware([adminMiddleware])
  .handler(async ({ context }) =>
    // 插件声明的 search 是列表页的筛选参数（字符串、数字或布尔），按可序列化类型交给页面
    (await readAdminPending(context.db)).map(({ search, ...item }) => ({
      ...item,
      ...(search && { search: search as Record<string, string | number | boolean> }),
    })),
  )

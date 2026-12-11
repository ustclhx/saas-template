import type { Database } from '@saas/db'
import { createServerOnlyFn } from '@tanstack/react-start'
import type { WebPluginModule } from '@web/features/plugins/contract.ts'
import { countAdminConfirmations } from './confirmations.functions.ts'

// 概况「待处理」只在服务端计数，确认服务按需 import()，不进客户端包
const countPendingConfirmations = createServerOnlyFn(async (db: Database) => {
  const { countPendingActions } = await import('@web/features/admin/confirmations/service.ts')
  return countPendingActions(db)
})

// admin-mcp 的 web 入口：后台「开发者」栏目加入 API 令牌页（openspec add-admin-mcp 任务 5.2）
// 与待本人确认列表（带数量，add-admin-step-up 任务 4.3）。菜单名按后台文案键登记，由服务端按后台语言取字：
// 本入口进公开页脚本，不导入后台文案。
export default {
  adminNav: [
    { section: 'developer', to: '/admin/api-tokens', label: 'admin_mcp_title', order: 80 },
    {
      section: 'developer',
      to: '/admin/confirmations',
      search: { offset: 0 },
      // 单条待确认的详情页 /admin/confirm/<id> 也归在这个标签下
      matches: ['/admin/confirm'],
      label: 'admin_confirm_nav',
      order: 90,
      count: () => countAdminConfirmations(),
    },
  ],
  adminPending: [
    {
      id: 'confirmations',
      label: 'admin_confirm_nav',
      order: 40,
      to: '/admin/confirmations',
      search: { offset: 0 },
      scope: 'deployment',
      count: countPendingConfirmations,
    },
  ],
} satisfies WebPluginModule

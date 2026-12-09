import { createFileRoute } from '@tanstack/react-router'

/**
 * 后台导出表格 `/admin/export/{orders|purchases|users}.csv?<当前筛选>`（admin-charts-console 决策 8）。
 * 处理模块按需加载，不进后台页面的入口包。
 */
export const Route = createFileRoute('/admin/export/$file')({
  server: {
    handlers: {
      GET: async ({ request, params }) =>
        (await import('../../../features/admin/export.server.ts')).handleAdminExport(
          request,
          params.file,
        ),
    },
  },
})

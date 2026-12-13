import { configuredSiteIds, isMultiSite } from '@saas/config'
import chartsCss from '@saas/ui/charts.css?url'
import { createFileRoute } from '@tanstack/react-router'
import {
  getAdminDashboard,
  getAdminDashboardBySite,
  getAdminPending,
} from '../../features/admin/dashboard.functions.ts'
import { optionalEnum, optionalString } from '../../features/routing/search.ts'
import { templateConfig } from '../../server/template-config.ts'

// validateSearch 会进水合即加载的路由树分包，不引入 zod。
const RANGES = [7, 30, 90] as const
type Range = (typeof RANGES)[number]
const siteIds = configuredSiteIds(templateConfig)
const multiSite = isMultiSite(templateConfig)
const allowedSites = multiSite ? [...siteIds, 'all'] : []

export const Route = createFileRoute('/admin/')({
  // 路由会合并原始参数，显式返回 undefined 才能清除非法站点和时间范围。
  validateSearch: (
    search: Record<string, unknown>,
  ): { range?: Range | undefined; site?: string | undefined } => {
    return {
      range: RANGES.find((value) => value === Number(search.range)),
      site: optionalEnum(optionalString(search.site), allowedSites),
    }
  },
  // 站点共用同一次读取的快照，只有切换时间范围时重新读取。
  loaderDeps: ({ search }) => ({ range: search.range ?? 30 }),
  loader: async ({ deps }) => {
    // 批量读取失败时，仍能独立显示全站待处理（admin-charts-console 4.1）。
    const [metrics, pending] = await Promise.allSettled([
      multiSite ? getAdminDashboardBySite({ data: deps }) : getAdminDashboard({ data: deps }),
      getAdminPending(),
    ])
    const result = metrics.status === 'fulfilled' ? metrics.value : null
    return {
      dashboard: result && !('multiSite' in result) ? result : null,
      batch: result && 'multiSite' in result ? result : null,
      pending: pending.status === 'fulfilled' ? pending.value : null,
    }
  },
  head: () => ({ links: [{ rel: 'stylesheet', href: chartsCss }] }),
  pendingMs: 150,
})

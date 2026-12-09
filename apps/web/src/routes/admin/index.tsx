import chartsCss from '@saas/ui/charts.css?url'
import { createFileRoute } from '@tanstack/react-router'
import { z } from 'zod'
import { getAdminDashboard, getAdminPending } from '../../features/admin/dashboard.functions.ts'
import { AdminDashboardView } from '../../features/admin/dashboard-view.tsx'

// 后台概况（openspec admin-charts-console 4.1）：时间范围在地址参数 range（7 / 30 / 90，默认 30）。
// 指标与待处理分开读取（Promise.allSettled），一个失败时只有对应区块报错并可重试；不轮询。
const searchSchema = z.object({
  range: z
    .union([z.literal(7), z.literal(30), z.literal(90)])
    .optional()
    .catch(undefined),
})

export const Route = createFileRoute('/admin/')({
  validateSearch: (search: Record<string, unknown>) =>
    searchSchema.parse({ range: Number(search.range) || undefined }),
  loaderDeps: ({ search }) => ({ range: search.range ?? 30 }),
  loader: async ({ deps }) => {
    const [dashboard, pending] = await Promise.allSettled([
      getAdminDashboard({ data: { range: deps.range } }),
      getAdminPending(),
    ])
    return {
      dashboard: dashboard.status === 'fulfilled' ? dashboard.value : null,
      pending: pending.status === 'fulfilled' ? pending.value : null,
    }
  },
  // 图表样式只在概况页引入（@saas/ui/charts 不进公开页）
  head: () => ({ links: [{ rel: 'stylesheet', href: chartsCss }] }),
  component: AdminOverview,
})

function AdminOverview() {
  const { dashboard, pending } = Route.useLoaderData()
  const { range } = Route.useLoaderDeps()
  const navigate = Route.useNavigate()
  return (
    <AdminDashboardView
      range={range}
      dashboard={dashboard}
      pending={pending}
      onRangeChange={(next) => {
        void navigate({ search: next === 30 ? {} : { range: next } })
      }}
    />
  )
}

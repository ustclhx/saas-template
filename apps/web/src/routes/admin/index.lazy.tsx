import { configuredSiteIds, isMultiSite } from '@saas/config'
import chartsCss from '@saas/ui/charts.css?url'
import { createLazyFileRoute } from '@tanstack/react-router'
import { AdminDashboardView } from '../../features/admin/dashboard-view.tsx'
import { compactSearch } from '../../features/routing/search.ts'
import { templateConfig } from '../../server/template-config.ts'

const siteIds = configuredSiteIds(templateConfig)
const multiSite = isMultiSite(templateConfig)

export const Route = createLazyFileRoute('/admin/')({
  ...(multiSite && {
    // 首次从其他后台页进入，路由 head 要等 loader 完成才生效，骨架和切换器已需要图表样式。
    pendingComponent: () => (
      <>
        <link rel="stylesheet" href={chartsCss} precedence="default" />
        <AdminOverview loading />
      </>
    ),
  }),
  component: AdminOverview,
})

function AdminOverview({ loading = false }: { loading?: boolean }) {
  const data = Route.useLoaderData()
  const { admin } = Route.useRouteContext()
  const { range } = Route.useLoaderDeps()
  const search = Route.useSearch()
  const navigate = Route.useNavigate()
  const selected = search.site ?? data?.batch?.hostSite ?? admin.hostSite ?? siteIds[0]
  return (
    <AdminDashboardView
      range={range}
      dashboard={data?.dashboard ?? null}
      pending={data?.pending ?? null}
      {...(multiSite &&
        selected && {
          scope: {
            selected,
            batch: loading ? undefined : data?.batch,
            onChange: (next: string) => {
              void navigate({ search: { ...search, site: next } })
            },
          },
        })}
      onRangeChange={(next) => {
        void navigate({
          search: compactSearch({ site: search.site, range: next === 30 ? undefined : next }),
        })
      }}
    />
  )
}

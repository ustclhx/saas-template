import { createLazyFileRoute } from '@tanstack/react-router'
import { AdminDashboardView } from '../../features/admin/dashboard-view.tsx'
import { compactSearch } from '../../features/routing/search.ts'
import { templateConfig } from '../../server/template-config.ts'

const siteIds = Object.keys(templateConfig.sites)
const multiSite = siteIds.length >= 2

export const Route = createLazyFileRoute('/admin/')({
  ...(multiSite && { pendingComponent: () => <AdminOverview loading /> }),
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

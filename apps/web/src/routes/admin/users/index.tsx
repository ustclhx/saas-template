import { DataTable, DataTableCard, dataTableCardAction } from '@saas/ui'
import { createFileRoute, Link } from '@tanstack/react-router'
import { AdminExportButton } from '../../../features/admin/export-button.tsx'
import { userRoleLabel } from '../../../features/admin/labels.ts'
import {
  adminListPage,
  adminListSearch,
  adminTableSort,
  filtersToSearch,
  offsetOfPage,
  sortOfTable,
} from '../../../features/admin/list.ts'
import { IdCell } from '../../../features/admin/list-cells.tsx'
import {
  AdminLabelBadge,
  AdminPage,
  adminTableLabels,
  formatDateTime,
} from '../../../features/admin/ui.tsx'
import { getAdminUsers } from '../../../features/admin/users.functions.ts'
import { m } from '../../../paraglide-admin/messages.js'

export const Route = createFileRoute('/admin/users/')({
  validateSearch: (search: Record<string, unknown>) => adminListSearch(['q', 'sort'])(search),
  loaderDeps: ({ search }) => search,
  loader: ({ deps }) => getAdminUsers({ data: deps }),
  component: Users,
})
function Users() {
  const data = Route.useLoaderData()
  const search = Route.useSearch()
  const navigate = Route.useNavigate()
  return (
    <AdminPage title={m.admin_users()}>
      <DataTable
        labels={adminTableLabels()}
        label={m.admin_users()}
        rows={data.rows}
        getRowId={(row) => row.id}
        columns={[
          {
            id: 'email',
            header: m.admin_email(),
            cell: (row) => (
              <Link to="/admin/users/$id" params={{ id: row.id }} className="underline">
                {row.email}
              </Link>
            ),
          },
          {
            id: 'time',
            header: m.admin_registered(),
            sortKey: 'time',
            className: 'whitespace-nowrap',
            cell: (row) => formatDateTime(row.createdAt),
          },
          { id: 'name', header: m.admin_name(), cell: (row) => row.name },
          {
            id: 'role',
            header: m.admin_role(),
            cell: (row) => <AdminLabelBadge label={userRoleLabel(row.role)} />,
          },
          {
            id: 'ban',
            header: m.admin_ban_status(),
            cell: (row) => (
              <AdminLabelBadge
                label={
                  row.banned
                    ? { text: m.admin_banned(), color: 'red' }
                    : { text: m.admin_active(), color: 'green' }
                }
              />
            ),
          },
          {
            id: 'id',
            header: m.admin_id(),
            hideOnMobile: true,
            cell: (row) => <IdCell ids={[row.id]} />,
          },
        ]}
        // 手机上每个用户一张两行卡片，整张点进用户详情（设计师 2026-12-09）
        mobileCard={(row) => (
          <Link to="/admin/users/$id" params={{ id: row.id }} className={dataTableCardAction}>
            <DataTableCard
              primary={row.email}
              trailing={<AdminLabelBadge label={userRoleLabel(row.role)} />}
              secondary={
                <>
                  {formatDateTime(row.createdAt)}
                  {row.banned ? (
                    <AdminLabelBadge label={{ text: m.admin_banned(), color: 'red' }} />
                  ) : null}
                </>
              }
            />
          </Link>
        )}
        page={adminListPage(search.offset, data)}
        sort={adminTableSort(search.sort)}
        onSortChange={(sort) =>
          void navigate({ search: { ...search, sort: sortOfTable(sort), offset: 0 } })
        }
        toolbarActions={<AdminExportButton table="users" search={search} />}
        filters={[
          { id: 'q', label: m.admin_search_users(), placeholder: m.admin_email_name_or_id() },
        ]}
        filterValues={{ q: search.q }}
        onPageChange={(page) =>
          void navigate({ search: { ...search, offset: offsetOfPage(page) } })
        }
        onFiltersChange={(values) =>
          void navigate({
            search: filtersToSearch(['q', 'sort'], { ...values, sort: search.sort ?? '' }),
          })
        }
      />
    </AdminPage>
  )
}

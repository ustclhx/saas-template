import { DataTable } from '@saas/ui'
import { createFileRoute, notFound as featureNotFound } from '@tanstack/react-router'
import { AdminExportButton } from '../../../features/admin/export-button.tsx'
import {
  paymentKindLabel,
  paymentModeLabel,
  paymentStatusLabel,
  providerName,
} from '../../../features/admin/labels.ts'
import {
  adminListPage,
  adminListSearch,
  adminTableSort,
  filtersToSearch,
  offsetOfPage,
  sortOfTable,
} from '../../../features/admin/list.ts'
import { IdCell, PayerCell } from '../../../features/admin/list-cells.tsx'
import {
  AdminLabelBadge,
  AdminPage,
  adminTableLabels,
  formatDateTime,
} from '../../../features/admin/ui.tsx'
import { getAdminBilling } from '../../../features/billing/admin.functions.ts'
import { adminMoney } from '../../../features/billing/admin-display.ts'
import { m } from '../../../paraglide-admin/messages.js'
import { templateConfig } from '../../../server/template-config.ts'

export const Route = createFileRoute('/admin/billing/')({
  beforeLoad: () => {
    if (!templateConfig.billing.enabled) throw featureNotFound()
  },
  validateSearch: (search: Record<string, unknown>) =>
    adminListSearch(['q', 'status', 'sort'])(search),
  loaderDeps: ({ search }) => search,
  loader: ({ deps }) => getAdminBilling({ data: deps }),
  errorComponent: () => <p role="alert">{m.admin_billing_data_is_unavailable_please_reload()}</p>,
  component: BillingAdmin,
})
function BillingAdmin() {
  const data = Route.useLoaderData()
  const search = Route.useSearch()
  const navigate = Route.useNavigate()
  return (
    <AdminPage title={m.admin_billing_administration()}>
      <div className="grid gap-2 rounded-lg border bg-card p-4 text-body">
        <p>
          <span className="text-muted-foreground">{m.admin_payment_mode()}</span>{' '}
          {data.mode ? (
            <AdminLabelBadge label={paymentModeLabel(data.mode)} />
          ) : (
            <span className="font-medium">{m.admin_payment_mode_unset()}</span>
          )}
        </p>
        <ul className="grid gap-1">
          {data.readiness.map((item) => (
            <li key={item.id} className="break-words">
              {providerName(item.id)}:{' '}
              <span className={item.available ? 'text-success-text' : 'text-muted-foreground'}>
                {item.available
                  ? m.admin_configured()
                  : m.admin_unavailable_provider_is_not_configured()}
              </span>
            </li>
          ))}
        </ul>
      </div>
      <DataTable
        labels={adminTableLabels()}
        label={m.admin_payments()}
        rows={data.rows}
        getRowId={(row) => row.id}
        columns={[
          {
            id: 'payer',
            header: m.admin_list_payer(),
            cell: (row) => <PayerCell email={row.payerEmail} workspaceId={row.workspaceId} />,
          },
          {
            id: 'time',
            header: m.admin_paid_at(),
            sortKey: 'time',
            className: 'whitespace-nowrap',
            cell: (row) => formatDateTime(row.paidAt),
          },
          {
            id: 'amount',
            header: m.admin_payment_amount(),
            sortKey: 'amount',
            className: 'whitespace-nowrap',
            cell: (row) => adminMoney(row.amount, row.currency),
          },
          {
            id: 'refunded',
            header: m.admin_refunded(),
            className: 'whitespace-nowrap',
            cell: (row) =>
              row.refundedAmount ? adminMoney(row.refundedAmount, row.currency) : '—',
          },
          {
            id: 'status',
            header: m.admin_status(),
            cell: (row) => <AdminLabelBadge label={paymentStatusLabel(row.status)} />,
          },
          {
            id: 'kind',
            header: m.admin_kind(),
            cell: (row) => <AdminLabelBadge label={paymentKindLabel(row.kind)} />,
          },
          { id: 'provider', header: m.admin_provider(), cell: (row) => providerName(row.provider) },
          {
            id: 'ids',
            header: m.admin_list_ids(),
            hideOnMobile: true,
            cell: (row) => <IdCell ids={[row.id, row.workspaceId]} />,
          },
        ]}
        page={adminListPage(search.offset, data)}
        sort={adminTableSort(search.sort)}
        onSortChange={(sort) =>
          void navigate({ search: { ...search, sort: sortOfTable(sort), offset: 0 } })
        }
        toolbarActions={<AdminExportButton table="orders" search={search} />}
        filters={[
          {
            id: 'q',
            label: m.admin_list_search(),
            placeholder: m.admin_list_search_orders_placeholder(),
          },
        ]}
        filterValues={{ q: search.q }}
        onPageChange={(page) =>
          void navigate({ search: { ...search, offset: offsetOfPage(page) } })
        }
        onFiltersChange={(values) =>
          void navigate({
            search: filtersToSearch(['q', 'status', 'sort'], {
              ...values,
              status: search.status ?? '',
              sort: search.sort ?? '',
            }),
          })
        }
      />
    </AdminPage>
  )
}

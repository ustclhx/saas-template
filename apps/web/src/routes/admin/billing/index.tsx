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
import { PayerCell } from '../../../features/admin/list-cells.tsx'
import { RecordDetails, type RecordDetailsCard } from '../../../features/admin/record-details.tsx'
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
    <AdminPage title={m.admin_payments()}>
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
            cell: (row) => (
              <PayerCell email={row.payerEmail} workspaceId={row.workspaceId} oneLine />
            ),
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
            sortKey: 'refunded',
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
            id: 'details',
            header: m.admin_details(),
            cell: (row) => <PaymentDetails row={row} />,
          },
        ]}
        mobileCard={(row) => (
          <PaymentDetails
            row={row}
            card={{
              primary: row.payerEmail ?? '—',
              trailing: adminMoney(row.amount, row.currency),
              secondary: (
                <>
                  {formatDateTime(row.paidAt)}
                  <AdminLabelBadge label={paymentStatusLabel(row.status)} />
                </>
              ),
            }}
          />
        )}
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

type PaymentRow = Awaited<ReturnType<typeof getAdminBilling>>['rows'][number]
function PaymentDetails({ row, card }: { row: PaymentRow; card?: RecordDetailsCard }) {
  return (
    <RecordDetails
      title={`${row.payerEmail ?? '—'} · ${adminMoney(row.amount, row.currency)}`}
      subtitle={formatDateTime(row.paidAt)}
      recordId={row.id}
      card={card}
      items={[
        {
          label: m.admin_list_payer(),
          value: <PayerCell email={row.payerEmail} workspaceId={row.workspaceId} />,
        },
        { label: m.admin_paid_at(), value: formatDateTime(row.paidAt) },
        { label: m.admin_payment_amount(), value: adminMoney(row.amount, row.currency) },
        {
          label: m.admin_refunded(),
          value: row.refundedAmount ? adminMoney(row.refundedAmount, row.currency) : null,
        },
        {
          label: m.admin_status(),
          value: <AdminLabelBadge label={paymentStatusLabel(row.status)} />,
        },
        { label: m.admin_kind(), value: <AdminLabelBadge label={paymentKindLabel(row.kind)} /> },
        { label: m.admin_provider(), value: providerName(row.provider) },
      ]}
      ids={[
        { label: m.admin_list_record_id(), value: row.id },
        { label: m.admin_list_workspace_id(), value: row.workspaceId },
        { label: m.admin_list_provider_payment_id(), value: row.providerPaymentId },
        { label: m.admin_list_purchase_id(), value: row.purchaseId },
        { label: m.admin_list_subscription_id(), value: row.subscriptionId },
      ]}
    />
  )
}

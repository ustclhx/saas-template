import { DataTable } from '@saas/ui'
import { createFileRoute, notFound as featureNotFound } from '@tanstack/react-router'
import { AdminExportButton } from '../../../features/admin/export-button.tsx'
import { providerName, purchaseStatusLabel } from '../../../features/admin/labels.ts'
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
import { getAdminPurchases } from '../../../features/billing/admin.functions.ts'
import { adminMoney } from '../../../features/billing/admin-display.ts'
import { m } from '../../../paraglide-admin/messages.js'
import { templateConfig } from '../../../server/template-config.ts'

export const Route = createFileRoute('/admin/billing/purchases')({
  beforeLoad: () => {
    if (!templateConfig.billing.enabled) throw featureNotFound()
  },
  validateSearch: (search: Record<string, unknown>) =>
    adminListSearch(['q', 'status', 'sort'])(search),
  loaderDeps: ({ search }) => search,
  loader: ({ deps }) => getAdminPurchases({ data: deps }),
  component: List,
})
function List() {
  const data = Route.useLoaderData()
  const search = Route.useSearch()
  const navigate = Route.useNavigate()
  return (
    <AdminPage title={m.admin_one_time_purchases()}>
      <DataTable
        labels={adminTableLabels()}
        label={m.admin_one_time_purchases()}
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
            header: m.admin_list_created_at(),
            sortKey: 'time',
            className: 'whitespace-nowrap',
            cell: (row) => formatDateTime(row.createdAt),
          },
          {
            id: 'amount',
            header: m.admin_payment_amount(),
            sortKey: 'amount',
            className: 'whitespace-nowrap',
            cell: (row) => adminMoney(row.amount, row.currency),
          },
          {
            id: 'status',
            header: m.admin_status(),
            cell: (row) => <AdminLabelBadge label={purchaseStatusLabel(row.status)} />,
          },
          {
            id: 'paid',
            header: m.admin_paid_at(),
            sortKey: 'paid',
            className: 'whitespace-nowrap',
            cell: (row) => formatDateTime(row.paidAt),
          },
          { id: 'provider', header: m.admin_provider(), cell: (row) => providerName(row.provider) },
          {
            id: 'details',
            header: m.admin_details(),
            cell: (row) => <PurchaseDetails row={row} />,
          },
        ]}
        mobileCard={(row) => (
          <PurchaseDetails
            row={row}
            card={{
              primary: row.payerEmail ?? '—',
              trailing: adminMoney(row.amount, row.currency),
              secondary: (
                <>
                  {formatDateTime(row.createdAt)}
                  <AdminLabelBadge label={purchaseStatusLabel(row.status)} />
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
        toolbarActions={<AdminExportButton table="purchases" search={search} />}
        filters={[
          {
            id: 'q',
            label: m.admin_list_search(),
            placeholder: m.admin_list_search_orders_placeholder(),
          },
          {
            // 默认只看已付成（服务端缺省同样按已付成），「全部」含未付成的结账
            id: 'status',
            label: m.admin_status(),
            type: 'select',
            options: [
              { value: 'paid', label: m.admin_label_purchase_paid() },
              { value: 'all', label: m.admin_list_status_all() },
              { value: 'pending', label: m.admin_label_purchase_pending() },
              { value: 'refunded', label: m.admin_label_purchase_refunded() },
              { value: 'failed', label: m.admin_label_purchase_failed() },
            ],
          },
        ]}
        filterValues={{ q: search.q, status: search.status ?? 'paid' }}
        onPageChange={(page) =>
          void navigate({ search: { ...search, offset: offsetOfPage(page) } })
        }
        onFiltersChange={(values) =>
          void navigate({
            search: filtersToSearch(['q', 'status', 'sort'], {
              ...values,
              // 默认值不写进地址
              status: values.status === 'paid' ? '' : (values.status ?? ''),
              sort: search.sort ?? '',
            }),
          })
        }
      />
    </AdminPage>
  )
}

type PurchaseRow = Awaited<ReturnType<typeof getAdminPurchases>>['rows'][number]
function PurchaseDetails({ row, card }: { row: PurchaseRow; card?: RecordDetailsCard }) {
  return (
    <RecordDetails
      title={`${row.payerEmail ?? '—'} · ${adminMoney(row.amount, row.currency)}`}
      subtitle={formatDateTime(row.createdAt)}
      recordId={row.id}
      card={card}
      items={[
        {
          label: m.admin_list_payer(),
          value: <PayerCell email={row.payerEmail} workspaceId={row.workspaceId} />,
        },
        { label: m.admin_list_created_at(), value: formatDateTime(row.createdAt) },
        { label: m.admin_paid_at(), value: formatDateTime(row.paidAt) },
        { label: m.admin_payment_amount(), value: adminMoney(row.amount, row.currency) },
        {
          label: m.admin_status(),
          value: <AdminLabelBadge label={purchaseStatusLabel(row.status)} />,
        },
        { label: m.admin_provider(), value: providerName(row.provider) },
      ]}
      ids={[
        { label: m.admin_list_record_id(), value: row.id },
        { label: m.admin_list_workspace_id(), value: row.workspaceId },
        { label: m.admin_list_provider_order_id(), value: row.providerOrderId },
      ]}
    />
  )
}

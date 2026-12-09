import { DataTable } from '@saas/ui'
import { createFileRoute, notFound as featureNotFound } from '@tanstack/react-router'
import { providerName, subscriptionStatusLabel } from '../../../features/admin/labels.ts'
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
import { getAdminSubscriptions } from '../../../features/billing/admin.functions.ts'
import { adminMoney } from '../../../features/billing/admin-display.ts'
import { m } from '../../../paraglide-admin/messages.js'
import { templateConfig } from '../../../server/template-config.ts'

export const Route = createFileRoute('/admin/billing/subscriptions')({
  beforeLoad: () => {
    if (!templateConfig.billing.enabled) throw featureNotFound()
  },
  validateSearch: (search: Record<string, unknown>) =>
    adminListSearch(['q', 'status', 'sort'])(search),
  loaderDeps: ({ search }) => search,
  loader: ({ deps }) => getAdminSubscriptions({ data: deps }),
  component: List,
})
function List() {
  const data = Route.useLoaderData()
  const search = Route.useSearch()
  const navigate = Route.useNavigate()
  return (
    <AdminPage title={m.admin_subscriptions()}>
      <DataTable
        labels={adminTableLabels()}
        label={m.admin_subscriptions()}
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
            header: m.admin_subscription_price_per_period(),
            sortKey: 'amount',
            className: 'whitespace-nowrap',
            cell: (row) => adminMoney(row.amount, row.currency),
          },
          {
            id: 'status',
            header: m.admin_status(),
            cell: (row) => <AdminLabelBadge label={subscriptionStatusLabel(row.status)} />,
          },
          {
            id: 'cancel',
            header: m.admin_cancellation(),
            className: 'whitespace-nowrap',
            // 没有安排取消时与其他空值一样显示「—」（设计师 2026-12-09）
            cell: (row) => (row.cancelAtPeriodEnd ? m.admin_at_period_end() : '—'),
          },
          {
            id: 'start',
            header: m.admin_period_start(),
            sortKey: 'start',
            className: 'whitespace-nowrap',
            cell: (row) => formatDateTime(row.currentPeriodStart),
          },
          {
            id: 'end',
            header: m.admin_period_end(),
            sortKey: 'end',
            className: 'whitespace-nowrap',
            cell: (row) => formatDateTime(row.currentPeriodEnd),
          },
          { id: 'provider', header: m.admin_provider(), cell: (row) => providerName(row.provider) },
          {
            id: 'details',
            header: m.admin_details(),
            cell: (row) => <SubscriptionDetails row={row} />,
          },
        ]}
        mobileCard={(row) => (
          <SubscriptionDetails
            row={row}
            card={{
              primary: row.payerEmail ?? '—',
              trailing: adminMoney(row.amount, row.currency),
              secondary: (
                <>
                  {formatDateTime(row.createdAt)}
                  <AdminLabelBadge label={subscriptionStatusLabel(row.status)} />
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

type SubscriptionRow = Awaited<ReturnType<typeof getAdminSubscriptions>>['rows'][number]
function SubscriptionDetails({ row, card }: { row: SubscriptionRow; card?: RecordDetailsCard }) {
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
        {
          label: m.admin_subscription_price_per_period(),
          value: adminMoney(row.amount, row.currency),
        },
        {
          label: m.admin_status(),
          value: <AdminLabelBadge label={subscriptionStatusLabel(row.status)} />,
        },
        {
          label: m.admin_cancellation(),
          value: row.cancelAtPeriodEnd ? m.admin_at_period_end() : null,
        },
        { label: m.admin_period_start(), value: formatDateTime(row.currentPeriodStart) },
        { label: m.admin_period_end(), value: formatDateTime(row.currentPeriodEnd) },
        { label: m.admin_provider(), value: providerName(row.provider) },
      ]}
      ids={[
        { label: m.admin_list_record_id(), value: row.id },
        { label: m.admin_list_workspace_id(), value: row.workspaceId },
        { label: m.admin_list_provider_subscription_id(), value: row.providerSubscriptionId },
      ]}
    />
  )
}

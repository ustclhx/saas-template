import { Button, DataTable } from '@saas/ui'
import { createFileRoute, notFound as featureNotFound, useRouter } from '@tanstack/react-router'
import { useState } from 'react'
import { providerName, webhookStatusLabel } from '../../../features/admin/labels.ts'
import {
  adminListPage,
  adminListSearch,
  adminTableSort,
  filtersToSearch,
  offsetOfPage,
  sortOfTable,
} from '../../../features/admin/list.ts'
import { IdCell } from '../../../features/admin/list-cells.tsx'
import { isStepUpCancelled } from '../../../features/admin/step-up/client.ts'
import { useStepUpCall } from '../../../features/admin/step-up/step-up-provider.tsx'
import {
  AdminLabelBadge,
  AdminPage,
  adminTableLabels,
  formatDateTime,
} from '../../../features/admin/ui.tsx'
import { getAdminWebhooks, replayAdminWebhook } from '../../../features/billing/admin.functions.ts'
import { m } from '../../../paraglide-admin/messages.js'
import { templateConfig } from '../../../server/template-config.ts'

export const Route = createFileRoute('/admin/billing/webhooks')({
  beforeLoad: () => {
    if (!templateConfig.billing.enabled) throw featureNotFound()
  },
  validateSearch: (search: Record<string, unknown>) =>
    adminListSearch(['q', 'status', 'sort'])(search),
  loaderDeps: ({ search }) => search,
  loader: ({ deps }) => getAdminWebhooks({ data: deps }),
  component: Webhooks,
})
function Webhooks() {
  const data = Route.useLoaderData()
  const search = Route.useSearch()
  const navigate = Route.useNavigate()
  const router = useRouter()
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  // 回调重放可能发放付款积分，为敏感操作：未重新验证时当场弹窗
  const replayCall = useStepUpCall(replayAdminWebhook, { action: m.admin_webhook_events() })
  async function replay(id: string) {
    setBusy(true)
    try {
      const result = await replayCall({ data: { webhookEventId: id } })
      if (isStepUpCancelled(result)) return
      setMessage(result.ok ? result.status : m.admin_replay_unavailable({ error: result.error }))
      await router.invalidate()
    } catch {
      setMessage(m.admin_replay_unavailable_reload_to_check_the_saved_record())
    } finally {
      setBusy(false)
    }
  }
  return (
    <AdminPage
      title={m.admin_webhook_events()}
      description={m.admin_events_without_an_associated_workspace_appear_only_when()}
    >
      {message && (
        <p role="status" className="text-body">
          {message}
        </p>
      )}
      <DataTable
        labels={adminTableLabels()}
        label={m.admin_webhook_events()}
        rows={data.rows}
        getRowId={(row) => row.id}
        columns={[
          {
            id: 'payer',
            header: m.admin_list_payer(),
            cell: (row) => <span className="break-all">{row.payerEmail ?? '—'}</span>,
          },
          {
            id: 'time',
            header: m.admin_list_received_at(),
            sortKey: 'time',
            className: 'whitespace-nowrap',
            cell: (row) => formatDateTime(row.receivedAt),
          },
          { id: 'provider', header: m.admin_provider(), cell: (row) => providerName(row.provider) },
          // 事件类型是支付平台自己的事件名（如 checkout.session.completed），照原样以等宽字显示
          {
            id: 'type',
            header: m.admin_type(),
            cell: (row) => <span className="font-mono text-caption">{row.type}</span>,
          },
          {
            id: 'status',
            header: m.admin_status(),
            cell: (row) => <AdminLabelBadge label={webhookStatusLabel(row.status)} />,
          },
          { id: 'attempts', header: m.admin_attempts_label(), cell: (row) => row.attempts },
          {
            id: 'replay',
            header: m.admin_replay(),
            cell: (row) =>
              row.status === 'failed' ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={busy || !row.replayAvailable}
                  onClick={() => void replay(row.id)}
                >
                  {row.replayAvailable
                    ? m.admin_replay_failed_event()
                    : m.admin_replay_unavailable_provider_not_configured()}
                </Button>
              ) : (
                <span className="text-muted-foreground">
                  {m.admin_only_failed_events_can_be_replayed()}
                </span>
              ),
          },
          {
            id: 'ids',
            header: m.admin_list_ids(),
            hideOnMobile: true,
            cell: (row) => <IdCell ids={[row.providerEventId, row.id]} />,
          },
        ]}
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

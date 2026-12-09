import { Button, DataTable } from '@saas/ui'
import { createFileRoute, notFound as featureNotFound, useRouter } from '@tanstack/react-router'
import { useState } from 'react'
import {
  providerName,
  webhookEventLabel,
  webhookStatusLabel,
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
  const replayProps = { busy, onReplay: (id: string) => void replay(id) }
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
            cell: (row) => (
              <PayerCell email={row.payerEmail} workspaceId={row.payerWorkspaceId} oneLine />
            ),
          },
          {
            id: 'time',
            header: m.admin_list_received_at(),
            sortKey: 'time',
            className: 'whitespace-nowrap',
            cell: (row) => formatDateTime(row.receivedAt),
          },
          { id: 'provider', header: m.admin_provider(), cell: (row) => providerName(row.provider) },
          // 平台事件名（如 checkout.session.completed）按含义显示，原名在详情里
          {
            id: 'type',
            header: m.admin_event(),
            cell: (row) => <AdminLabelBadge label={webhookEventLabel(row.type)} />,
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
            // 只有失败的事件能重放，其余行显示「—」（设计师 2026-12-09：不逐行重复说明）
            cell: (row) =>
              row.status === 'failed' ? <ReplayButton row={row} compact {...replayProps} /> : '—',
          },
          {
            id: 'details',
            header: m.admin_details(),
            cell: (row) => <WebhookDetails row={row} {...replayProps} />,
          },
        ]}
        mobileCard={(row) => (
          <WebhookDetails
            row={row}
            {...replayProps}
            card={{
              primary: row.payerEmail ?? webhookEventLabel(row.type).text,
              trailing: providerName(row.provider),
              secondary: (
                <>
                  {formatDateTime(row.receivedAt)}
                  <AdminLabelBadge label={webhookStatusLabel(row.status)} />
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

type WebhookRow = Awaited<ReturnType<typeof getAdminWebhooks>>['rows'][number]

interface ReplayProps {
  readonly busy: boolean
  readonly onReplay: (id: string) => void
}

function ReplayButton({
  row,
  busy,
  onReplay,
  compact,
}: { row: WebhookRow; compact?: boolean } & ReplayProps) {
  // 列表里只写「重放」，没配置支付平台时原因放悬停提示；详情面板里写完整原因（设计师 2026-12-09）
  const reason = row.replayAvailable
    ? undefined
    : m.admin_replay_unavailable_provider_not_configured()
  return (
    <span title={compact ? reason : undefined} className="inline-block w-fit">
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={busy || !row.replayAvailable}
        onClick={() => onReplay(row.id)}
      >
        {compact ? m.admin_replay() : (reason ?? m.admin_replay_failed_event())}
      </Button>
    </span>
  )
}
function WebhookDetails({
  row,
  card,
  ...replay
}: { row: WebhookRow; card?: RecordDetailsCard } & ReplayProps) {
  return (
    <RecordDetails
      title={`${webhookEventLabel(row.type).text} · ${formatDateTime(row.receivedAt)}`}
      subtitle={row.payerEmail ?? providerName(row.provider)}
      recordId={row.id}
      card={card}
      items={[
        {
          label: m.admin_list_payer(),
          value: <PayerCell email={row.payerEmail} workspaceId={row.payerWorkspaceId} />,
        },
        { label: m.admin_list_received_at(), value: formatDateTime(row.receivedAt) },
        { label: m.admin_list_processed_at(), value: formatDateTime(row.processedAt) },
        { label: m.admin_provider(), value: providerName(row.provider) },
        {
          label: m.admin_event(),
          value: <AdminLabelBadge label={webhookEventLabel(row.type)} />,
        },
        {
          label: m.admin_status(),
          value: <AdminLabelBadge label={webhookStatusLabel(row.status)} />,
        },
        { label: m.admin_attempts_label(), value: row.attempts },
        ...(row.error ? [{ label: m.admin_list_error(), value: row.error }] : []),
      ]}
      ids={[
        { label: m.admin_list_event_name(), value: row.type },
        { label: m.admin_list_record_id(), value: row.id },
        { label: m.admin_list_provider_event_id(), value: row.providerEventId },
        { label: m.admin_list_workspace_id(), value: row.payerWorkspaceId },
      ]}
    >
      {/* 手机上没有重放列，失败的事件在详情里重放 */}
      {row.status === 'failed' ? <ReplayButton row={row} {...replay} /> : null}
    </RecordDetails>
  )
}

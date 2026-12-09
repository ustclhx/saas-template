import { DataTable } from '@saas/ui'
import { createFileRoute } from '@tanstack/react-router'
import { useEffect, useState } from 'react'
import { getAdminAuditLogs } from '../../features/admin/audit.functions.ts'
import { auditActionLabel, auditTargetLabel } from '../../features/admin/labels.ts'
import {
  adminListPage,
  adminListSearch,
  filtersToSearch,
  offsetOfPage,
} from '../../features/admin/list.ts'
import { IdCell } from '../../features/admin/list-cells.tsx'
import { RecordDetails, type RecordDetailsCard } from '../../features/admin/record-details.tsx'
import {
  AdminLabelBadge,
  AdminPage,
  adminTableLabels,
  formatDateTime,
} from '../../features/admin/ui.tsx'
import { m } from '../../paraglide-admin/messages.js'

const filters = ['actor', 'workspaceId', 'action', 'from', 'to'] as const
export const Route = createFileRoute('/admin/audit')({
  validateSearch: (search: Record<string, unknown>) => adminListSearch(filters)(search),
  loaderDeps: ({ search }) => search,
  loader: ({ deps }) => getAdminAuditLogs({ data: deps }),
  component: Audit,
})
function Audit() {
  // SSR 按钮在水合完成前不可交互，避免首次点击丢失。
  const [ready, setReady] = useState(false)
  useEffect(() => setReady(true), [])
  const data = Route.useLoaderData()
  const search = Route.useSearch()
  const navigate = Route.useNavigate()
  return (
    <AdminPage
      title={m.admin_audit_log()}
      description={m.admin_dates_use_utc_and_include_both_selected_days()}
    >
      <fieldset disabled={!ready} className="min-w-0">
        <DataTable
          labels={adminTableLabels()}
          label={m.admin_audit_log()}
          rows={data.rows}
          getRowId={(row) => row.log.id}
          columns={[
            {
              id: 'at',
              header: m.admin_list_time(),
              className: 'whitespace-nowrap',
              cell: ({ log }) => formatDateTime(log.createdAt),
            },
            {
              id: 'actor',
              header: m.admin_actor(),
              // 邮箱一行、放不下省略（悬停看全），编号在下一行（设计师 2026-12-09）
              cell: (row) => (
                <span className="grid max-w-64 gap-0.5">
                  <span className="truncate" title={row.actorEmail ?? undefined}>
                    {actorName(row)}
                  </span>
                  {row.log.actorUserId ? (
                    <span
                      className="truncate font-mono text-caption text-muted-foreground"
                      title={row.log.actorUserId}
                    >
                      {row.log.actorUserId}
                    </span>
                  ) : null}
                </span>
              ),
            },
            {
              id: 'action',
              header: m.admin_action(),
              cell: ({ log }) => <AdminLabelBadge label={auditActionLabel(log.action)} />,
            },
            {
              id: 'target',
              header: m.admin_target(),
              cell: ({ log }) =>
                log.targetType || log.targetId ? (
                  <span className="grid gap-0.5">
                    {log.targetType ? (
                      <span>
                        <AdminLabelBadge label={auditTargetLabel(log.targetType)} />
                      </span>
                    ) : null}
                    {log.targetId ? <IdCell ids={[log.targetId]} /> : null}
                  </span>
                ) : (
                  '—'
                ),
            },
            {
              id: 'space',
              header: m.admin_workspace(),
              cell: ({ log }) => (log.workspaceId ? <IdCell ids={[log.workspaceId]} /> : '—'),
            },
            {
              id: 'ip',
              header: m.admin_source_ip(),
              className: 'whitespace-nowrap',
              cell: ({ log }) => log.ip ?? '—',
            },
            {
              id: 'details',
              header: m.admin_details(),
              cell: (row) => <AuditDetails row={row} />,
            },
          ]}
          mobileCard={(row) => (
            <AuditDetails
              row={row}
              card={{
                primary: actorName(row),
                trailing: <AdminLabelBadge label={auditActionLabel(row.log.action)} />,
                secondary: (
                  <>
                    {formatDateTime(row.log.createdAt)}
                    {row.log.targetType ? (
                      <AdminLabelBadge label={auditTargetLabel(row.log.targetType)} />
                    ) : null}
                  </>
                ),
              }}
            />
          )}
          page={adminListPage(search.offset, data)}
          filters={[
            {
              id: 'actor',
              label: m.admin_actor(),
              placeholder: m.admin_user_id_or_email_actual_admin_id(),
            },
            { id: 'workspaceId', label: m.admin_workspace_id() },
            // 按完整动作名精确筛：带渠道、任务名的动作与项目自定义动作也能筛，原名在列表徽标的悬停提示里
            {
              id: 'action',
              label: m.admin_action(),
              placeholder: m.admin_list_audit_action_placeholder(),
            },
            { id: 'from', label: m.admin_from_utc(), placeholder: 'YYYY-MM-DD' },
            { id: 'to', label: m.admin_to_utc(), placeholder: 'YYYY-MM-DD' },
          ]}
          filterValues={{
            actor: search.actor,
            workspaceId: search.workspaceId,
            action: search.action,
            from: search.from,
            to: search.to,
          }}
          onPageChange={(page) =>
            void navigate({ search: { ...search, offset: offsetOfPage(page) } })
          }
          onFiltersChange={(values) => void navigate({ search: filtersToSearch(filters, values) })}
        />
      </fieldset>
    </AdminPage>
  )
}

type AuditRow = Awaited<ReturnType<typeof getAdminAuditLogs>>['rows'][number]
const actorName = ({ log, actorEmail }: AuditRow) =>
  actorEmail ?? (log.actorUserId ? '—' : m.admin_system())

function AuditDetails({ row, card }: { row: AuditRow; card?: RecordDetailsCard }) {
  const { log } = row
  const action = auditActionLabel(log.action)
  return (
    <RecordDetails
      title={`${action.text} · ${formatDateTime(log.createdAt)}`}
      subtitle={actorName(row)}
      recordId={log.id}
      card={card}
      items={[
        { label: m.admin_list_time(), value: formatDateTime(log.createdAt) },
        { label: m.admin_actor(), value: actorName(row) },
        { label: m.admin_action(), value: <AdminLabelBadge label={action} /> },
        {
          label: m.admin_target(),
          value: log.targetType ? (
            <AdminLabelBadge label={auditTargetLabel(log.targetType)} />
          ) : null,
        },
        { label: m.admin_source_ip(), value: log.ip },
        {
          label: m.admin_list_audit_meta(),
          value: log.meta ? (
            <pre className="whitespace-pre-wrap break-all font-mono text-caption">
              {JSON.stringify(log.meta, null, 2)}
            </pre>
          ) : null,
        },
      ]}
      ids={[
        { label: m.admin_list_audit_action_name(), value: log.action },
        { label: m.admin_list_actor_id(), value: log.actorUserId },
        { label: m.admin_list_target_id(), value: log.targetId },
        { label: m.admin_list_workspace_id(), value: log.workspaceId },
        { label: m.admin_list_record_id(), value: log.id },
      ]}
    />
  )
}

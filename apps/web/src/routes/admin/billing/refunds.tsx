import { Button, DataTable, Input, Textarea } from '@saas/ui'
import { createFileRoute, notFound as featureNotFound, useRouter } from '@tanstack/react-router'
import { useState } from 'react'
import { providerName, refundStatusLabel } from '../../../features/admin/labels.ts'
import {
  ADMIN_SORTS,
  adminListPage,
  adminListSearch,
  filtersToSearch,
  offsetOfPage,
} from '../../../features/admin/list.ts'
import { IdCell, PayerCell } from '../../../features/admin/list-cells.tsx'
import { isStepUpCancelled, type StepUpCancelled } from '../../../features/admin/step-up/client.ts'
import { useStepUpCall } from '../../../features/admin/step-up/step-up-provider.tsx'
import {
  AdminLabelBadge,
  AdminPage,
  adminTableLabels,
  Field,
  formatDateTime,
  panelClass,
} from '../../../features/admin/ui.tsx'
import {
  completeAdminRefund,
  getAdminRefunds,
  retryAdminRefundEmail,
  reviewAdminRefund,
} from '../../../features/billing/admin.functions.ts'
import { adminMoney } from '../../../features/billing/admin-display.ts'
import {
  adminRefundDoneMessage,
  adminRefundErrorMessage,
} from '../../../features/billing/admin-refund-messages.ts'
import { holdReloadDuring } from '../../../features/routing/chunk-reload.ts'
import { m } from '../../../paraglide-admin/messages.js'
import { templateConfig } from '../../../server/template-config.ts'

export const Route = createFileRoute('/admin/billing/refunds')({
  beforeLoad: () => {
    if (!templateConfig.billing.enabled) throw featureNotFound()
  },
  validateSearch: (search: Record<string, unknown>) =>
    adminListSearch(['q', 'status', 'sort'])(search),
  loaderDeps: ({ search }) => search,
  loader: ({ deps }) => getAdminRefunds({ data: deps }),
  errorComponent: () => <p role="alert">{m.admin_refund_data_is_unavailable_please_reload()}</p>,
  component: Refunds,
})
function Refunds() {
  const { rows, hasMore } = Route.useLoaderData()
  const search = Route.useSearch()
  const navigate = Route.useNavigate()
  return (
    <AdminPage title={m.admin_refund_reviews()}>
      <DataTable
        labels={adminTableLabels()}
        label={m.admin_refund_requests()}
        rows={rows}
        getRowId={(row) => row.id}
        columns={[
          { id: 'review', header: m.admin_refund_review(), cell: (row) => <Refund row={row} /> },
        ]}
        page={adminListPage(search.offset, { hasMore })}
        filters={[
          {
            id: 'q',
            label: m.admin_list_search(),
            placeholder: m.admin_list_search_orders_placeholder(),
          },
          {
            // 每行是一张审核卡片、没有可点的表头，排序放在筛选里
            id: 'sort',
            label: m.admin_list_sort(),
            type: 'select',
            options: ADMIN_SORTS.map((value) => ({ value, label: sortLabel(value) })),
          },
        ]}
        filterValues={{ q: search.q, sort: search.sort ?? 'time.desc' }}
        onPageChange={(page) =>
          void navigate({ search: { ...search, offset: offsetOfPage(page) } })
        }
        onFiltersChange={(values) =>
          void navigate({
            search: filtersToSearch(['q', 'status', 'sort'], {
              ...values,
              status: search.status ?? '',
              // 默认排序不写进地址
              sort: values.sort === 'time.desc' ? '' : (values.sort ?? ''),
            }),
          })
        }
      />
      {/* 退款规则放在表格下方的正文里，页头只留标题 */}
      <div className="grid gap-1 text-caption text-muted-foreground">
        <p>{m.admin_original_and_remaining_credits_include_held_or_revoked()}</p>
        <p>{m.admin_a_full_refund_revokes_all_remaining_credits_for()}</p>
      </div>
    </AdminPage>
  )
}
function sortLabel(sort: (typeof ADMIN_SORTS)[number]) {
  switch (sort) {
    case 'time.desc':
      return m.admin_list_sort_time_desc()
    case 'time.asc':
      return m.admin_list_sort_time_asc()
    case 'amount.desc':
      return m.admin_list_sort_amount_desc()
    case 'amount.asc':
      return m.admin_list_sort_amount_asc()
  }
}
type RefundRow = Awaited<ReturnType<typeof getAdminRefunds>>['rows'][number]
function Refund({ row }: { row: RefundRow }) {
  const router = useRouter()
  const [note, setNote] = useState('')
  const [cents, setCents] = useState('')
  const [refundId, setRefundId] = useState('')
  const [proof, setProof] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  // 退款通过与手动退款为敏感操作：未重新验证时当场弹窗，通过后用同一份参数（金额、备注）自动提交
  const review = useStepUpCall(reviewAdminRefund, { action: m.admin_refund({ id: row.id }) })
  const complete = useStepUpCall(completeAdminRefund, {
    action: m.admin_mark_manual_refund_complete(),
  })
  async function act(
    action: () => Promise<
      { ok: true; status: string } | { ok: false; error: string } | StepUpCancelled
    >,
  ) {
    setBusy(true)
    try {
      // 请求挂起期间不让脚本分块失效触发的自动刷新打断（即使已离开本页）
      const result = await holdReloadDuring(action)
      // 取消验证：未执行，已填写的金额与备注保留
      if (isStepUpCancelled(result)) return
      setMessage(
        result.ok ? adminRefundDoneMessage(result.status) : adminRefundErrorMessage(result.error),
      )
      await router.invalidate()
    } catch {
      setMessage(m.admin_action_unavailable_reload_to_check_saved_status_before())
    } finally {
      setBusy(false)
    }
  }
  function decide(decision: 'approve' | 'reject', approvedAmount?: number) {
    return act(() =>
      review({
        data: {
          requestId: row.id,
          decision,
          reviewNote: note,
          ...(approvedAmount === undefined ? {} : { approvedAmount }),
        },
      }),
    )
  }
  return (
    <article aria-label={m.admin_refund({ id: row.id })} className="grid min-w-0 gap-3 py-2">
      <h3 className="break-all font-semibold">
        <PayerCell email={row.payerEmail} workspaceId={row.workspaceId} />
      </h3>
      <div className="grid gap-1 break-words text-body">
        <p>
          {formatDateTime(row.createdAt)} · {providerName(row.provider)} {m.admin_status_inline()}{' '}
          <AdminLabelBadge label={refundStatusLabel(row.status)} />
        </p>
        <IdCell ids={[row.id, row.paymentId, row.workspaceId]} />
        <p>
          {m.admin_reason_label()} {row.reason}
        </p>
        <p>
          {m.admin_requested()}{' '}
          {row.requestedAmount === null
            ? m.admin_full_remaining_payment()
            : adminMoney(row.requestedAmount, row.currency)}{' '}
          {m.admin_remaining_refundable()} {adminMoney(row.remainingRefundable, row.currency)}
        </p>
        <p>
          {m.admin_approved()}{' '}
          {row.approvedAmount === null
            ? m.admin_none()
            : adminMoney(row.approvedAmount, row.currency)}{' '}
          {m.admin_review_note()} {row.reviewNote || m.admin_none()}
        </p>
        <p>
          {m.admin_original_credits()} {row.originalCredits} {m.admin_remaining_credits()}{' '}
          {row.remainingCredits}
        </p>
      </div>
      {!row.providerAvailable && (
        <p className="text-muted-foreground text-body">
          {m.admin_provider_not_configured_approval_manual_completion_and_api()}
        </p>
      )}
      {row.status === 'pending' && (
        <fieldset disabled={busy} className={panelClass('default', 'max-w-2xl')}>
          <legend className="px-1 font-medium text-body">{m.admin_review_decision()}</legend>
          <Field label={m.admin_review_note_field()} htmlFor={`${row.id}-note`}>
            <Textarea
              id={`${row.id}-note`}
              value={note}
              maxLength={2000}
              onChange={(event) => setNote(event.target.value)}
            />
          </Field>
          <div className="flex flex-wrap items-end gap-3">
            <Button
              type="button"
              disabled={!row.providerAvailable || row.remainingRefundable <= 0}
              onClick={() => decide('approve')}
            >
              {m.admin_approve_full_refund()}
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={!note.trim()}
              onClick={() => decide('reject')}
            >
              {m.admin_reject_refund()}
            </Button>
          </div>
          <div className="flex flex-wrap items-end gap-3">
            <Field label={m.admin_partial_amount_usd_cents()} htmlFor={`${row.id}-cents`}>
              <Input
                id={`${row.id}-cents`}
                className="w-48"
                type="number"
                min="1"
                max={row.remainingRefundable}
                step="1"
                value={cents}
                onChange={(event) => setCents(event.target.value)}
              />
            </Field>
            <Button
              type="button"
              variant="outline"
              disabled={
                !row.providerAvailable ||
                !Number.isInteger(Number(cents)) ||
                Number(cents) <= 0 ||
                Number(cents) >= row.remainingRefundable
              }
              onClick={() => decide('approve', Number(cents))}
            >
              {m.admin_approve_partial_refund()}
            </Button>
          </div>
        </fieldset>
      )}
      {row.status === 'approved' && row.providerAvailable && !row.manualAvailable && (
        <Button
          type="button"
          className="w-fit"
          disabled={busy}
          onClick={() =>
            act(() =>
              review({
                data: {
                  requestId: row.id,
                  decision: 'approve',
                  reviewNote: row.reviewNote ?? '',
                  ...(row.approvedAmount === null ? {} : { approvedAmount: row.approvedAmount }),
                },
              }),
            )
          }
        >
          {m.admin_retry_approved_refund_api()}
        </Button>
      )}
      {row.status === 'approved' && row.manualAvailable && (
        <fieldset disabled={busy} className={panelClass('default', 'max-w-2xl')}>
          <legend className="px-1 font-medium text-body">
            {m.admin_manual_platform_completion()}
          </legend>
          <Field label={m.admin_platform_refund_id()} htmlFor={`${row.id}-refund-id`}>
            <Input
              id={`${row.id}-refund-id`}
              value={refundId}
              maxLength={2000}
              onChange={(event) => setRefundId(event.target.value)}
            />
          </Field>
          <Field label={m.admin_platform_proof()} htmlFor={`${row.id}-proof`}>
            <Textarea
              id={`${row.id}-proof`}
              value={proof}
              maxLength={2000}
              onChange={(event) => setProof(event.target.value)}
            />
          </Field>
          <Button
            type="button"
            className="w-fit"
            disabled={!refundId.trim() || !proof.trim()}
            onClick={() =>
              act(() =>
                complete({
                  data: { requestId: row.id, providerRefundId: refundId, proof },
                }),
              )
            }
          >
            {m.admin_mark_manual_refund_complete()}
          </Button>
        </fieldset>
      )}
      {row.status !== 'pending' && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="w-fit"
          disabled={busy}
          onClick={() => act(() => retryAdminRefundEmail({ data: { requestId: row.id } }))}
        >
          {m.admin_retry_refund_email()}
        </Button>
      )}
      <p role="status" className="text-body">
        {message}
      </p>
    </article>
  )
}

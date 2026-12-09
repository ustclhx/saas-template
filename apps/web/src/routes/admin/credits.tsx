import { newId } from '@saas/shared'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  DataTable,
  DataTableCard,
  type DataTableColumn,
  Input,
  Textarea,
} from '@saas/ui'
import { createFileRoute, notFound as featureNotFound, useRouter } from '@tanstack/react-router'
import { useState } from 'react'
import { adjustCredits, getAdminCredits } from '../../features/admin/credits.functions.ts'
import { creditBatchStatusLabel, creditSourceLabel } from '../../features/admin/labels.ts'
import {
  adminListPage,
  adminListSearch,
  filtersToSearch,
  offsetOfPage,
} from '../../features/admin/list.ts'
import { IdCell } from '../../features/admin/list-cells.tsx'
import { isStepUpCancelled } from '../../features/admin/step-up/client.ts'
import { useStepUpCall } from '../../features/admin/step-up/step-up-provider.tsx'
import { dateTimeInputToIso } from '../../features/admin/time.ts'
import {
  AdminLabelBadge,
  AdminPage,
  adminTableLabels,
  Field,
  formatDateTime,
  Panel,
} from '../../features/admin/ui.tsx'
import { m } from '../../paraglide-admin/messages.js'
import { templateConfig } from '../../server/template-config.ts'

export const Route = createFileRoute('/admin/credits')({
  beforeLoad: () => {
    if (!templateConfig.credits.enabled) throw featureNotFound()
  },
  validateSearch: (search: Record<string, unknown>) => adminListSearch(['workspaceId'])(search),
  loaderDeps: ({ search }) => search,
  loader: ({ deps }) => getAdminCredits({ data: deps }),
  component: Credits,
})
type CreditBatch = Awaited<ReturnType<typeof getAdminCredits>>['rows'][number]

function Credits() {
  const data = Route.useLoaderData()
  const search = Route.useSearch()
  const navigate = Route.useNavigate()
  const router = useRouter()
  const [amount, setAmount] = useState('')
  const [expiresAt, setExpiresAt] = useState('')
  const [reason, setReason] = useState('')
  const [adjustmentId, setAdjustmentId] = useState(newId)
  const [pending, setPending] = useState<Parameters<typeof adjustCredits>[0]['data'] | null>(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  // 确认框：open 与目标分开保存，关闭后目标保留到退场动画结束，说明文字不会在淡出时变空
  const [revokeOpen, setRevokeOpen] = useState(false)
  const [revokeTarget, setRevokeTarget] = useState<CreditBatch | null>(null)
  // 积分调整为敏感操作：未重新验证时当场弹窗，通过后用同一份参数（含 adjustmentId）继续
  const adjust = useStepUpCall(adjustCredits, { action: m.admin_credit_adjustments() })
  async function submit(input: Parameters<typeof adjustCredits>[0]['data']) {
    setPending(input)
    setBusy(true)
    try {
      const result = await adjust({ data: input })
      if (isStepUpCancelled(result)) {
        // 取消验证：请求未执行，表单内容保留，可直接再次提交
        setPending(null)
        return
      }
      if (result.ok) {
        setMessage(
          result.replayed ? m.admin_adjustment_already_applied() : m.admin_adjustment_applied(),
        )
        setPending(null)
        setAdjustmentId(newId())
        setReason('')
      } else {
        setMessage(m.admin_adjustment_unavailable({ error: result.error }))
        setPending(null)
        setAdjustmentId(newId())
      }
      await router.invalidate()
    } catch {
      setMessage(m.admin_request_failed_retry_the_same_adjustment_to_check())
    } finally {
      setBusy(false)
    }
  }
  async function confirmRevoke() {
    if (!revokeTarget || busy) return
    // 请求期间保持打开并显示加载态；无论成功失败，结果都写在页面状态行，完成后再关闭
    await submit({
      kind: 'revoke',
      adjustmentId,
      workspaceId: revokeTarget.workspaceId,
      grantId: revokeTarget.id,
      reason,
    })
    setRevokeOpen(false)
  }
  // DataTable 按函数调用渲染单元格（tasks 4.2），每次渲染新建列不会重新挂载行内按钮，确认框关闭后焦点回到按钮
  const columns: DataTableColumn<CreditBatch>[] = [
    {
      id: 'source',
      header: m.admin_source(),
      cell: (row) => <AdminLabelBadge label={creditSourceLabel(row.source)} />,
    },
    {
      id: 'amount',
      header: m.admin_amount_remaining(),
      cell: (row) => `${row.amount} / ${row.remaining}`,
    },
    {
      id: 'expiration',
      header: m.admin_expiration(),
      cell: (row) => (row.expiresAt ? formatDateTime(row.expiresAt) : m.admin_never()),
    },
    {
      id: 'status',
      header: m.admin_status(),
      cell: (row) => <AdminLabelBadge label={creditBatchStatusLabel(row.status)} />,
    },
    {
      id: 'revoke',
      header: m.admin_revoke_remaining(),
      cell: (row) => revokeButton(row),
    },
    {
      id: 'id',
      header: m.admin_batch(),
      hideOnMobile: true,
      cell: (row) => <IdCell ids={[row.id]} />,
    },
  ]
  // 手机上每个批次一张两行卡片，不用横滑：来源与数量、到期时间与状态，撤销按钮在第二行（设计师 2026-12-09）
  function mobileCard(row: CreditBatch) {
    return (
      <span className="flex items-center gap-2 pr-3">
        <DataTableCard
          primary={creditSourceLabel(row.source).text}
          trailing={`${row.amount} / ${row.remaining}`}
          secondary={
            <>
              {row.expiresAt ? formatDateTime(row.expiresAt) : m.admin_never()}
              <AdminLabelBadge label={creditBatchStatusLabel(row.status)} />
            </>
          }
        />
        {revokeButton(row)}
      </span>
    )
  }
  // 按函数调用渲染（不当作组件类型），每次渲染不重新挂载，确认框关闭后焦点回到按钮
  function revokeButton(row: CreditBatch) {
    return (
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={busy || Boolean(pending) || !reason.trim() || row.status !== 'active'}
        onClick={() => {
          setRevokeTarget(row)
          setRevokeOpen(true)
        }}
      >
        {m.admin_revoke_batch()}
      </Button>
    )
  }
  return (
    <AdminPage
      title={m.admin_credit_adjustments()}
      description={m.admin_grant_or_revoke_credits_for_one_workspace_filter()}
    >
      {data.balance && (
        <dl className="flex flex-wrap gap-x-6 gap-y-1 text-body">
          <div className="flex gap-1">
            <dt className="text-muted-foreground">{m.admin_available()}</dt>
            <dd className="font-medium">{data.balance.available}</dd>
          </div>
          <div className="flex gap-1">
            <dt className="text-muted-foreground">{m.admin_held()}</dt>
            <dd className="font-medium">{data.balance.held}</dd>
          </div>
          <div className="flex gap-1">
            <dt className="text-muted-foreground">{m.admin_debt()}</dt>
            <dd className="font-medium">{data.balance.debt}</dd>
          </div>
        </dl>
      )}
      {pending ? (
        <Button
          type="button"
          className="w-fit"
          disabled={busy}
          onClick={() => void submit(pending)}
        >
          {m.admin_retry_same_adjustment()}
        </Button>
      ) : (
        <Panel className="max-w-2xl">
          <fieldset disabled={busy || !search.workspaceId} className="grid min-w-0 gap-4">
            <legend className="mb-3 font-semibold">{m.admin_add_credits()}</legend>
            {!search.workspaceId && (
              <p className="text-muted-foreground text-body">
                {m.admin_enter_a_workspace_id_in_the_filter_below()}
              </p>
            )}
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label={m.admin_amount()} htmlFor="credit-amount">
                <Input
                  id="credit-amount"
                  type="number"
                  min="1"
                  step="1"
                  max="2147483647"
                  value={amount}
                  onChange={(event) => setAmount(event.target.value)}
                />
              </Field>
              <Field label={m.admin_expiration_optional()} htmlFor="credit-expires">
                <Input
                  id="credit-expires"
                  type="datetime-local"
                  value={expiresAt}
                  onChange={(event) => setExpiresAt(event.target.value)}
                />
              </Field>
            </div>
            <Field
              label={m.admin_reason()}
              htmlFor="credit-reason"
              description={m.admin_required_for_grants_and_for_revoking_a_batch()}
            >
              <Textarea
                id="credit-reason"
                value={reason}
                maxLength={2000}
                onChange={(event) => setReason(event.target.value)}
              />
            </Field>
            <Button
              type="button"
              className="w-fit"
              disabled={
                !reason.trim() ||
                !Number.isInteger(Number(amount)) ||
                Number(amount) <= 0 ||
                Number(amount) > 2_147_483_647
              }
              onClick={() => {
                if (search.workspaceId)
                  void submit({
                    kind: 'grant',
                    adjustmentId,
                    workspaceId: search.workspaceId,
                    amount: Number(amount),
                    expiresAt: dateTimeInputToIso(expiresAt),
                    reason,
                  })
              }}
            >
              {m.admin_add_credits()}
            </Button>
          </fieldset>
        </Panel>
      )}
      <p role="status" className="min-h-5 text-body">
        {message}
      </p>
      <DataTable
        labels={adminTableLabels()}
        label={m.admin_credit_batches()}
        rows={data.rows}
        getRowId={(row) => row.id}
        columns={columns}
        mobileCard={mobileCard}
        page={adminListPage(search.offset, data)}
        filters={[{ id: 'workspaceId', label: m.admin_workspace_id() }]}
        filterValues={{ workspaceId: search.workspaceId }}
        onPageChange={(page) =>
          void navigate({ search: { ...search, offset: offsetOfPage(page) } })
        }
        onFiltersChange={(values) =>
          void navigate({ search: filtersToSearch(['workspaceId'], values) })
        }
      />
      <AlertDialog
        open={revokeOpen}
        onOpenChange={(open) => {
          // 请求进行中忽略 Escape，避免关闭后结果无处展示
          if (!busy) setRevokeOpen(open)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{m.admin_revoke_batch_confirm_title()}</AlertDialogTitle>
            <AlertDialogDescription>
              {m.admin_revoke_batch_confirm_description({ batchId: revokeTarget?.id ?? '' })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>{m.common_cancel()}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              loading={busy}
              onClick={(event) => {
                // 阻止 Radix 立即关闭，等请求完成后由 confirmRevoke 关闭
                event.preventDefault()
                void confirmRevoke()
              }}
            >
              {m.admin_revoke_batch()}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </AdminPage>
  )
}

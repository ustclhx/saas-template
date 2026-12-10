import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Badge,
  Button,
} from '@saas/ui'
import { useEffect, useState } from 'react'
import { m } from '../../paraglide-admin/messages.js'
import { setAdminUserTestAccount } from './users.functions.ts'

/**
 * 用户详情的测试账号标记（exclude-test-accounts-from-metrics 决策 8）：只影响后台统计、可随时撤回，
 * 确认一次即可，不要求重新验证。管理员本来就不计入统计，由页面改为显示说明。
 */
export function TestAccountControl({
  userId,
  testAccount,
  onChanged,
}: {
  userId: string
  testAccount: boolean
  onChanged: () => Promise<void> | void
}) {
  const [ready, setReady] = useState(false)
  useEffect(() => setReady(true), [])
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  const action = testAccount ? m.admin_test_account_unmark() : m.admin_test_account_mark()

  async function confirm() {
    setBusy(true)
    setError(false)
    try {
      await setAdminUserTestAccount({ data: { userId, testAccount: !testAccount } })
      setOpen(false)
      await onChanged()
    } catch {
      setError(true)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-3">
      {testAccount ? (
        <Badge size="compact" color="gray">
          {m.admin_test_account_badge()}
        </Badge>
      ) : null}
      <Button
        variant="outline"
        disabled={!ready || busy}
        onClick={() => {
          setError(false)
          setOpen(true)
        }}
      >
        {action}
      </Button>
      <AlertDialog
        open={open}
        onOpenChange={(next) => {
          // 请求进行中忽略 Escape，避免关闭后结果无处展示
          if (!busy) setOpen(next)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{action}</AlertDialogTitle>
            <AlertDialogDescription>
              {testAccount
                ? m.admin_test_account_unmark_confirm()
                : m.admin_test_account_mark_confirm()}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {error ? (
            <p role="alert" className="text-destructive text-body">
              {m.admin_operation_failed_reload_to_check_the_current_state()}
            </p>
          ) : null}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>{m.common_cancel()}</AlertDialogCancel>
            <AlertDialogAction
              loading={busy}
              onClick={(event) => {
                // 等请求完成后再关闭
                event.preventDefault()
                void confirm()
              }}
            >
              {action}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

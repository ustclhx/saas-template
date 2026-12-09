import { Link } from '@tanstack/react-router'

/**
 * 订单类列表共用的单元格（admin-charts-console 任务 6.1）：付款人邮箱进空间详情，编号收在窄屏隐藏的一列，
 * 等宽小字、可整段选中复制。
 */

export function PayerCell({
  email,
  workspaceId,
}: {
  email: string | null
  workspaceId: string | null
}) {
  const text = email ?? '—'
  if (!workspaceId) return <span className="break-all">{text}</span>
  return (
    <Link to="/admin/workspaces/$id" params={{ id: workspaceId }} className="break-all underline">
      {text}
    </Link>
  )
}

export function IdCell({ ids }: { ids: readonly (string | null | undefined)[] }) {
  return (
    <span className="grid gap-0.5 font-mono text-caption text-muted-foreground">
      {ids.filter(Boolean).map((id) => (
        <span key={id} className="select-all">
          {id}
        </span>
      ))}
    </span>
  )
}

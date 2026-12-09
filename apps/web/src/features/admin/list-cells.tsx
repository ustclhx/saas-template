import { Link } from '@tanstack/react-router'

/**
 * 订单类列表共用的单元格（admin-charts-console 任务 6.1）：付款人邮箱进空间详情，编号收在窄屏隐藏的一列，
 * 等宽小字、可整段选中复制。
 */

export function PayerCell({
  email,
  workspaceId,
  oneLine,
}: {
  email: string | null
  workspaceId: string | null
  /** 列表里一行、放不下省略（悬停看全）；详情面板里完整换行显示 */
  oneLine?: boolean
}) {
  const text = email ?? '—'
  const wrap = oneLine ? 'block max-w-64 truncate' : 'break-all'
  const title = oneLine ? (email ?? undefined) : undefined
  if (!workspaceId)
    return (
      <span className={wrap} title={title}>
        {text}
      </span>
    )
  return (
    <Link
      to="/admin/workspaces/$id"
      params={{ id: workspaceId }}
      className={`${wrap} underline`}
      title={title}
    >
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

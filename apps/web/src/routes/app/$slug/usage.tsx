import { Button } from '@saas/ui'
import { createFileRoute, notFound as featureNotFound } from '@tanstack/react-router'
import { useEffect, useState } from 'react'
import { TopbarPageTitle } from '../../../features/app-shell/bar.tsx'
import { getCustomerUsage } from '../../../features/billing/customer.functions.ts'
import { formatBillingDate, formatBillingDateTime } from '../../../features/billing/format.ts'
import { m } from '../../../paraglide/messages.js'
import { templateConfig } from '../../../server/template-config.ts'

export const Route = createFileRoute('/app/$slug/usage')({
  beforeLoad: () => {
    if (!templateConfig.credits.enabled) throw featureNotFound()
  },
  loader: ({ params }) => getCustomerUsage({ data: { slug: params.slug } }),
  staleTime: 0,
  component: UsagePage,
})

// 批次来源、状态与流水类型是数据库枚举（packages/db/src/schema/credits.ts）；未知值原样显示
const sourceLabels: Record<string, () => string> = {
  subscription: m.billing_page_subscription,
  purchase: m.usage_page_source_purchase,
  signup: m.billing_page_signup,
  daily: m.daily_credits_source,
  admin: m.usage_page_source_admin,
  refund: m.usage_page_source_refund,
  promo: m.usage_page_source_promo,
}
const statusLabels: Record<string, () => string> = {
  active: m.billing_page_status_active,
  expired: m.usage_page_status_expired,
  revoked: m.usage_page_status_revoked,
}
const typeLabels: Record<string, () => string> = {
  grant: m.usage_page_type_grant,
  consume: m.usage_page_type_consume,
  expire: m.usage_page_type_expire,
  refund: m.usage_page_type_refund,
  revoke: m.usage_page_type_revoke,
  adjust: m.usage_page_type_adjust,
  debt: m.usage_page_type_debt,
  debt_repay: m.usage_page_type_debt_repay,
}
const label = (labels: Record<string, () => string>, value: string) => labels[value]?.() ?? value

function UsagePage() {
  const initial = Route.useLoaderData()
  const { slug } = Route.useParams()
  const [page, setPage] = useState(initial)
  const [ready, setReady] = useState(false)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  useEffect(() => setReady(true), [])
  useEffect(() => setPage(initial), [initial])
  async function next(kind: 'ledger' | 'batches') {
    const cursor = kind === 'ledger' ? page.ledger.nextCursor : page.batches?.nextCursor
    if (!cursor) return
    setBusy(true)
    setMessage('')
    try {
      const result = await getCustomerUsage({ data: { slug, kind, cursor, limit: 25 } })
      setPage((old) =>
        kind === 'ledger'
          ? { ...old, ledger: result.ledger }
          : { ...old, batches: result.batches, balance: result.balance },
      )
    } catch {
      setMessage(m.usage_page_load_failed())
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="grid gap-6">
      <TopbarPageTitle>{m.usage_page_title()}</TopbarPageTitle>
      {page.balance ? (
        <p>
          {m.usage_page_balance({
            available: page.balance.available,
            held: page.balance.held,
            debt: page.balance.debt,
          })}
        </p>
      ) : (
        <p>{m.usage_page_own_activity()}</p>
      )}
      {page.batches && (
        <section className="grid gap-3">
          <h2 className="font-semibold">{m.usage_page_batches()}</h2>
          {/* 表格比手机屏宽时在盒内横向滚动，不撑宽页面；w-full 保持宽屏下铺满。
              单元格样式照账单页付款记录表；流水表日期不折行、长编号用小号等宽字，避免行高被挤高 */}
          <div className="overflow-x-auto rounded-lg border bg-card">
            <table className="w-full text-left">
              <thead className="border-b text-caption text-muted-foreground">
                <tr>
                  <th className="px-3 py-2 font-medium">{m.usage_page_col_source()}</th>
                  <th className="px-3 py-2 font-medium">{m.usage_page_col_granted()}</th>
                  <th className="px-3 py-2 font-medium">{m.usage_page_col_remaining()}</th>
                  <th className="px-3 py-2 font-medium">{m.usage_page_col_status()}</th>
                  <th className="px-3 py-2 font-medium">{m.usage_page_col_expiry()}</th>
                </tr>
              </thead>
              <tbody>
                {page.batches.items.map((batch) => (
                  <tr key={batch.id} className="border-b last:border-b-0">
                    <td className="px-3 py-2">{label(sourceLabels, batch.source)}</td>
                    <td className="px-3 py-2">{batch.amount}</td>
                    <td className="px-3 py-2">{batch.remaining}</td>
                    <td className="px-3 py-2">{label(statusLabels, batch.status)}</td>
                    <td className="px-3 py-2">
                      {batch.expiresAt
                        ? formatBillingDate(batch.expiresAt)
                        : m.usage_page_no_expiry()}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {page.batches.items.length === 0 && <p>{m.usage_page_batches_empty()}</p>}
          <Button
            disabled={!ready || busy || !page.batches.nextCursor}
            onClick={() => void next('batches')}
          >
            {m.usage_page_older_batches()}
          </Button>
        </section>
      )}
      <section className="grid gap-3">
        <h2 className="font-semibold">{m.usage_page_ledger()}</h2>
        <div className="overflow-x-auto rounded-lg border bg-card">
          <table className="w-full text-left">
            <thead className="border-b text-caption text-muted-foreground">
              <tr>
                <th className="px-3 py-2 font-medium">{m.usage_page_col_date()}</th>
                <th className="px-3 py-2 font-medium">{m.usage_page_col_type()}</th>
                <th className="px-3 py-2 text-right font-medium">{m.usage_page_col_credits()}</th>
                <th className="px-3 py-2 font-medium">{m.usage_page_col_reference()}</th>
                <th className="px-3 py-2 font-medium">{m.usage_page_col_batch()}</th>
              </tr>
            </thead>
            <tbody>
              {page.ledger.items.map((item) => (
                <tr key={item.id} className="border-b last:border-b-0">
                  <td className="whitespace-nowrap px-3 py-2">
                    {formatBillingDateTime(item.createdAt)}
                  </td>
                  <td className="px-3 py-2">{label(typeLabels, item.type)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">
                    {item.delta > 0 ? '+' : ''}
                    {item.delta}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2 font-mono text-caption">
                    {item.refType === 'daily' ? m.daily_credits_source() : item.refType}
                    {item.refType !== 'daily' && item.refId ? ` · ${item.refId}` : ''}
                  </td>
                  {/* 批次编号截断并在 title 给出完整值，宽屏侧边栏布局下流水表不必横向滚动 */}
                  <td
                    className="max-w-32 truncate px-3 py-2 font-mono text-caption"
                    title={item.grantId ?? undefined}
                  >
                    {item.grantId ?? '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {page.ledger.items.length === 0 && <p>{m.usage_page_ledger_empty()}</p>}
        <Button
          disabled={!ready || busy || !page.ledger.nextCursor}
          onClick={() => void next('ledger')}
        >
          {m.usage_page_older_activity()}
        </Button>
      </section>
      {message && <p role="status">{message}</p>}
    </div>
  )
}

import { Button } from '@saas/ui'
import { createFileRoute, notFound as featureNotFound } from '@tanstack/react-router'
import { useEffect, useState } from 'react'
import { TopbarPageTitle } from '../../../features/app-shell/bar.tsx'
import { getCustomerUsage } from '../../../features/billing/customer.functions.ts'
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
      setMessage('Unable to load usage. Please try again.')
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="grid gap-6">
      <TopbarPageTitle>Credit usage</TopbarPageTitle>
      {page.balance ? (
        <p>
          Available: {page.balance.available} · Held: {page.balance.held} · Debt:{' '}
          {page.balance.debt}
        </p>
      ) : (
        <p>Your own credit activity is shown below.</p>
      )}
      {page.batches && (
        <section className="grid gap-3">
          <h2 className="font-semibold">Credit batches</h2>
          {/* 表格比手机屏宽时在盒内横向滚动，不撑宽页面；w-full 保持宽屏下铺满。
              单元格样式照账单页付款记录表；流水表日期不折行、长编号用小号等宽字，避免行高被挤高 */}
          <div className="overflow-x-auto rounded-lg border bg-card">
            <table className="w-full text-left">
              <thead className="border-b text-caption text-muted-foreground">
                <tr>
                  <th className="px-3 py-2 font-medium">Source</th>
                  <th className="px-3 py-2 font-medium">Granted</th>
                  <th className="px-3 py-2 font-medium">Remaining</th>
                  <th className="px-3 py-2 font-medium">Status</th>
                  <th className="px-3 py-2 font-medium">Expiry</th>
                </tr>
              </thead>
              <tbody>
                {page.batches.items.map((batch) => (
                  <tr key={batch.id} className="border-b last:border-b-0">
                    <td className="px-3 py-2">
                      {batch.source === 'daily' ? m.daily_credits_source() : batch.source}
                    </td>
                    <td className="px-3 py-2">{batch.amount}</td>
                    <td className="px-3 py-2">{batch.remaining}</td>
                    <td className="px-3 py-2">{batch.status}</td>
                    <td className="px-3 py-2">
                      {batch.expiresAt
                        ? new Date(batch.expiresAt).toLocaleDateString('en-US', { timeZone: 'UTC' })
                        : 'No expiry'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {page.batches.items.length === 0 && <p>No credit batches yet.</p>}
          <Button
            disabled={!ready || busy || !page.batches.nextCursor}
            onClick={() => void next('batches')}
          >
            Older batches
          </Button>
        </section>
      )}
      <section className="grid gap-3">
        <h2 className="font-semibold">Credit ledger</h2>
        <div className="overflow-x-auto rounded-lg border bg-card">
          <table className="w-full text-left">
            <thead className="border-b text-caption text-muted-foreground">
              <tr>
                <th className="px-3 py-2 font-medium">Date</th>
                <th className="px-3 py-2 font-medium">Type</th>
                <th className="px-3 py-2 text-right font-medium">Credits</th>
                <th className="px-3 py-2 font-medium">Reference</th>
                <th className="px-3 py-2 font-medium">Batch</th>
              </tr>
            </thead>
            <tbody>
              {page.ledger.items.map((item) => (
                <tr key={item.id} className="border-b last:border-b-0">
                  <td className="whitespace-nowrap px-3 py-2">
                    {new Date(item.createdAt).toLocaleString('en-US', { timeZone: 'UTC' })}
                  </td>
                  <td className="px-3 py-2">{item.type}</td>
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
        {page.ledger.items.length === 0 && <p>No credit activity yet.</p>}
        <Button
          disabled={!ready || busy || !page.ledger.nextCursor}
          onClick={() => void next('ledger')}
        >
          Older activity
        </Button>
      </section>
      {message && <p role="status">{message}</p>}
    </div>
  )
}

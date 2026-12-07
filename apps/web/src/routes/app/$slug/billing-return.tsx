import { Button } from '@saas/ui'
import { createFileRoute, notFound as featureNotFound, Link } from '@tanstack/react-router'
import { useEffect, useState } from 'react'
import { TopbarPageTitle } from '../../../features/app-shell/bar.tsx'
import {
  confirmCustomerCheckout,
  getCheckoutReceipt,
} from '../../../features/billing/customer.functions.ts'
import {
  RETURN_POLL_MS,
  RETURN_SLOW_MS,
  returnStatus,
  shouldPoll,
} from '../../../features/billing/return-status.ts'
import { holdReloadDuring } from '../../../features/routing/chunk-reload.ts'
import { compactSearch, optionalEnum, optionalString } from '../../../features/routing/search.ts'
import { m } from '../../../paraglide/messages.js'
import { templateConfig } from '../../../server/template-config.ts'

export const Route = createFileRoute('/app/$slug/billing-return')({
  beforeLoad: () => {
    if (!templateConfig.billing.enabled) throw featureNotFound()
  },
  validateSearch: (search: Record<string, unknown>) =>
    compactSearch({
      provider: optionalEnum(search.provider, ['stripe', 'paypal', 'creem', 'paddle', 'polar']),
      token: optionalString(search.token, 255),
      subscription_id: optionalString(search.subscription_id, 255),
      providerRef: optionalString(search.providerRef, 255),
      canceled: optionalString(search.canceled),
    }),
  component: BillingReturnPage,
  // 侧边栏布局下本页没有导航项：顶部条标题由路由声明，服务端首屏即输出（设计规范 §6）
  staticData: { shellPageTitle: () => m.billing_return_title() },
})
function BillingReturnPage() {
  const search = Route.useSearch()
  const { slug } = Route.useParams()
  // 同一路由换了一笔结账时整页重新挂载：到账、确认与提示状态都不沿用上一笔
  const checkout = `${slug}:${search.provider ?? ''}:${search.providerRef ?? search.token ?? ''}:${search.subscription_id ?? ''}`
  return <BillingReturn key={checkout} />
}
function BillingReturn() {
  const search = Route.useSearch()
  const { slug } = Route.useParams()
  const [ready, setReady] = useState(false)
  const [busy, setBusy] = useState(false)
  const [confirmed, setConfirmed] = useState(false)
  const [message, setMessage] = useState('')
  useEffect(() => setReady(true), [])
  const providerRef = search.providerRef ?? search.token
  // PayPal 订阅回跳也携带 token，但只有一次性订单需要 capture。
  const canConfirm =
    search.provider === 'paypal' &&
    search.canceled !== 'true' &&
    search.subscription_id === undefined &&
    Boolean(providerRef)
  async function confirm() {
    if (!canConfirm || !search.provider || !providerRef) return
    setBusy(true)
    try {
      // 请求挂起期间不让脚本分块失效触发的自动刷新打断（即使已点「返回账单」离开本页）
      const provider = search.provider
      const result = await holdReloadDuring(() =>
        confirmCustomerCheckout({ data: { slug, provider, providerRef } }),
      )
      setConfirmed(result.ok)
      setMessage(
        result.ok ? m.billing_return_confirm_submitted() : m.billing_return_confirm_rejected(),
      )
    } catch {
      setMessage(m.billing_return_confirm_failed())
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="grid gap-4">
      {/* 侧边栏布局下标题在顶部条 h1（staticData.shellPageTitle），顶部布局下这里是页面 h1（设计规范 §6） */}
      <TopbarPageTitle>{m.billing_return_title()}</TopbarPageTitle>
      {search.canceled === 'true' ? (
        <p>{m.billing_return_canceled()}</p>
      ) : (search.provider === 'stripe' || search.provider === 'paypal') &&
        (providerRef || search.subscription_id) &&
        (!canConfirm || confirmed) ? (
        <PaymentStatus
          slug={slug}
          provider={search.provider}
          {...(providerRef ? { providerRef } : {})}
          {...(search.subscription_id ? { subscriptionId: search.subscription_id } : {})}
        />
      ) : (
        <p>{m.billing_return_pending()}</p>
      )}
      {canConfirm && (
        <Button disabled={!ready || busy || confirmed} onClick={() => void confirm()}>
          {m.billing_return_confirm()}
        </Button>
      )}
      {message && <p role="status">{message}</p>}
      <Link to="/app/$slug/billing" params={{ slug }} className="underline">
        {m.billing_return_back()}
      </Link>
    </div>
  )
}

/** 按本次结账（或订阅）编号确认是否入账；慢的时候讲清楚不用重复付款、离开也会到账、多久没到找谁 */
function PaymentStatus({
  slug,
  provider,
  providerRef,
  subscriptionId,
}: {
  slug: string
  provider: 'stripe' | 'paypal'
  providerRef?: string
  subscriptionId?: string
}) {
  const [received, setReceived] = useState(false)
  const [slow, setSlow] = useState(false)
  useEffect(() => {
    const openedAt = Date.now()
    let stopped = false
    let pollTimer: ReturnType<typeof setTimeout> | undefined
    // 慢提示单独计时，不等卡住的请求返回
    const slowTimer = setTimeout(() => setSlow(true), RETURN_SLOW_MS)
    async function check() {
      if (stopped || !shouldPoll(openedAt, Date.now())) return
      try {
        const result = await getCheckoutReceipt({
          data: {
            slug,
            provider,
            ...(providerRef ? { providerRef } : {}),
            ...(subscriptionId ? { subscriptionId } : {}),
          },
        })
        if (stopped) return
        if (result.received) {
          setReceived(true)
          clearTimeout(slowTimer)
          return
        }
      } catch {
        // 读取失败不打断等待，下一轮再查
      }
      if (!stopped) pollTimer = setTimeout(() => void check(), RETURN_POLL_MS)
    }
    void check()
    return () => {
      stopped = true
      clearTimeout(slowTimer)
      if (pollTimer) clearTimeout(pollTimer)
    }
  }, [slug, provider, providerRef, subscriptionId])
  const status = returnStatus(received, slow)
  if (status === 'received') return <p role="status">{m.billing_return_received()}</p>
  if (status === 'checking') return <p role="status">{m.billing_return_checking()}</p>
  const email = templateConfig.app.supportEmail
  const [before, after = ''] = m.billing_return_slow({ email }).split(email)
  return (
    <p role="status">
      {before}
      <a className="underline" href={`mailto:${email}`}>
        {email}
      </a>
      {after}
    </p>
  )
}

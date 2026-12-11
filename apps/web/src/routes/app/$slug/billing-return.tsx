import { Button } from '@saas/ui'
import { createFileRoute, notFound as featureNotFound, Link } from '@tanstack/react-router'
import { useEffect, useState } from 'react'
import { TopbarPageTitle } from '../../../features/app-shell/bar.tsx'
import { sessionEndMessage } from '../../../features/auth/session-end.ts'
import { useMountedRef } from '../../../features/auth/use-mounted.ts'
import { confirmCustomerCheckout } from '../../../features/billing/customer.functions.ts'
import { PaymentStatus } from '../../../features/billing/payment-status.tsx'
import {
  checkoutKey,
  needsPayPalConfirm,
  receiptQuery,
} from '../../../features/billing/return-status.ts'
import { usePageLocale } from '../../../features/i18n/page-locale.ts'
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
  return <BillingReturn key={checkoutKey(slug, search)} />
}
function BillingReturn() {
  const search = Route.useSearch()
  const { slug } = Route.useParams()
  const pageLocale = usePageLocale()
  const mounted = useMountedRef()
  const [ready, setReady] = useState(false)
  const [busy, setBusy] = useState(false)
  const [confirmed, setConfirmed] = useState(false)
  const [message, setMessage] = useState('')
  useEffect(() => setReady(true), [])
  const providerRef = search.providerRef ?? search.token
  // PayPal 订阅回跳也携带 token，但只有一次性订单需要 capture。
  const canConfirm = needsPayPalConfirm(search)
  const query = receiptQuery(slug, search, confirmed)
  async function confirm() {
    if (!canConfirm || !search.provider || !providerRef) return
    setBusy(true)
    try {
      // 请求挂起期间不让脚本分块失效触发的自动刷新打断（即使已点「返回账单」离开本页）
      const provider = search.provider
      const result = await holdReloadDuring(() =>
        confirmCustomerCheckout({ data: { slug, provider, providerRef } }),
      )
      if (!mounted.current) return
      setConfirmed(result.ok)
      setMessage(
        result.ok ? m.billing_return_confirm_submitted() : m.billing_return_confirm_rejected(),
      )
    } catch (error) {
      if (!mounted.current) return
      setMessage(sessionEndMessage(error, pageLocale) ?? m.billing_return_confirm_failed())
    } finally {
      if (mounted.current) setBusy(false)
    }
  }
  return (
    <div className="grid gap-4">
      {/* 侧边栏布局下标题在顶部条 h1（staticData.shellPageTitle），顶部布局下这里是页面 h1（设计规范 §6） */}
      <TopbarPageTitle>{m.billing_return_title()}</TopbarPageTitle>
      {search.canceled === 'true' ? (
        <p>{m.billing_return_canceled()}</p>
      ) : query ? (
        <PaymentStatus query={query} supportEmail={templateConfig.app.supportEmail} />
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

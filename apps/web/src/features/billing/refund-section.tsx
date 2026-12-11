import {
  Alert,
  AlertDescription,
  Button,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  Textarea,
} from '@saas/ui'
import { useRouter } from '@tanstack/react-router'
import { useEffect, useId, useState } from 'react'
import { m } from '../../paraglide/messages.js'
import { getLocale } from '../../paraglide/runtime.js'
import { templateConfig } from '../../server/template-config.ts'
import { sessionEndMessage } from '../auth/session-end.ts'
import { useMountedRef } from '../auth/use-mounted.ts'
import { usePageLocale } from '../i18n/page-locale.ts'
import { formatPrice } from '../marketing/sections/pricing.tsx'
import { holdReloadDuring } from '../routing/chunk-reload.ts'
import { providerName } from './billing-sections.tsx'
import { formatBillingDate } from './format.ts'
import { type getCustomerRefunds, requestCustomerRefund } from './refund.functions.ts'

export function RefundSection({
  slug,
  page,
  readOnly,
  pendingPayments,
}: {
  slug: string
  page: Awaited<ReturnType<typeof getCustomerRefunds>>
  readOnly: boolean
  pendingPayments: string[]
}) {
  const [ready, setReady] = useState(false)
  const [busy, setBusy] = useState(false)
  const paymentSelectId = useId()
  const reasonId = useId()
  const [paymentId, setPaymentId] = useState('')
  const [reason, setReason] = useState('')
  const [contactEmail, setContactEmail] = useState(page?.contactEmail ?? '')
  const [message, setMessage] = useState('')
  const router = useRouter()
  const pageLocale = usePageLocale()
  const mounted = useMountedRef()
  useEffect(() => setReady(true), [])
  if (!page) return null
  const eligible = page.payments.filter((p) => !pendingPayments.includes(p.id))
  // 收款关闭时服务端拒绝提交：不论有没有可退款付款都不给表单，只说明暂不可在线申请并给客服邮箱
  const blocked = !page.canSubmit
  const payments = page.canSubmit ? eligible : []
  const selectedPayment = payments.find((payment) => payment.id === paymentId)
  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setBusy(true)
    setMessage('')
    try {
      // 请求挂起期间不让脚本分块失效触发的自动刷新打断（即使已离开本页）
      const result = await holdReloadDuring(() =>
        requestCustomerRefund({ data: { slug, paymentId, reason, contactEmail } }),
      )
      if (!mounted.current) return
      setMessage(
        result.ok
          ? m.refund_section_submitted()
          : result.error === 'REFUND_ALREADY_PENDING'
            ? m.refund_error_pending()
            : m.refund_error_reload(),
      )
      if (result.ok) {
        setPaymentId('')
        setReason('')
        await router.invalidate()
      }
    } catch (error) {
      if (!mounted.current) return
      setMessage(sessionEndMessage(error, pageLocale) ?? m.refund_error_unknown())
    } finally {
      if (mounted.current) setBusy(false)
    }
  }
  return (
    <section className="grid gap-3 rounded-xl border p-6">
      <h3 className="font-semibold">{m.refund_section_title()}</h3>
      <p>{m.refund_section_window({ days: page.windowDays })}</p>
      {/* 联系邮箱说明对应表单里的联系邮箱，表单不显示时一并隐藏，避免和客服邮箱混淆 */}
      {!blocked && <p>{m.refund_section_contact_note()}</p>}
      {blocked && <RefundUnavailable email={templateConfig.app.supportEmail} />}
      {payments.length > 0 ? (
        <form
          onSubmit={(e) => void submit(e)}
          aria-label={m.refund_section_title()}
          className="grid gap-3"
        >
          <div className="grid gap-2">
            <label htmlFor={paymentSelectId}>{m.refund_section_payment()}</label>
            <Select
              required
              value={selectedPayment ? paymentId : ''}
              onValueChange={setPaymentId}
              disabled={readOnly || busy}
            >
              <SelectTrigger
                id={paymentSelectId}
                className="w-full"
                placeholder={m.refund_section_choose_payment()}
              />
              <SelectContent>
                {payments.map((p, index) => (
                  <SelectItem key={p.id} index={index} value={p.id}>
                    {providerName(p.provider)} · {formatBillingDate(p.paidAt)} ·{' '}
                    {formatPrice(p.remainingRefundable, p.currency, getLocale(), { exact: true })}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <label htmlFor={reasonId}>
            {m.refund_section_reason()}{' '}
            <Textarea
              id={reasonId}
              required
              maxLength={2000}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              disabled={readOnly || busy}
            />
          </label>
          <label>
            {m.refund_section_contact_email()}{' '}
            <input
              required
              type="email"
              maxLength={254}
              value={contactEmail}
              onChange={(e) => setContactEmail(e.target.value)}
              disabled={readOnly || busy}
            />
          </label>
          <Button
            type="submit"
            disabled={
              !ready || busy || readOnly || !selectedPayment || !reason.trim() || !contactEmail
            }
          >
            {m.refund_section_submit()}
          </Button>
        </form>
      ) : (
        !blocked && <p>{m.refund_section_none()}</p>
      )}
      {message && <p role="status">{message}</p>}
    </section>
  )
}

/** 收款关闭时的提示：客服邮箱可点击发邮件 */
function RefundUnavailable({ email }: { email: string }) {
  const [before, after = ''] = m.refund_section_unavailable({ email }).split(email)
  return (
    <Alert>
      <AlertDescription>
        <p>
          {before}
          <a className="underline" href={`mailto:${email}`}>
            {email}
          </a>
          {after}
        </p>
      </AlertDescription>
    </Alert>
  )
}

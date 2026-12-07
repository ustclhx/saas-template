import { useEffect, useState } from 'react'
import { m } from '../../paraglide/messages.js'
import { getCheckoutReceipt } from './customer.functions.ts'
import {
  RETURN_POLL_MS,
  RETURN_SLOW_MS,
  type ReceiptQuery,
  returnStatus,
  shouldPoll,
} from './return-status.ts'

/**
 * 付款回跳页按这一笔的编号确认是否入账；慢的时候讲清楚不用重复付款、离开也会到账、多久没到找谁。
 * 标签页隐藏时暂停查询（无人看时不查库），回到前台立即查一次，截止时间仍从打开页面算起。
 */
export function PaymentStatus({
  query,
  supportEmail,
}: {
  query: ReceiptQuery
  supportEmail: string
}) {
  const [received, setReceived] = useState(false)
  const [slow, setSlow] = useState(false)
  const queryKey = JSON.stringify(query)
  useEffect(() => {
    const data = JSON.parse(queryKey) as ReceiptQuery
    const openedAt = Date.now()
    let stopped = false
    let pollTimer: ReturnType<typeof setTimeout> | undefined
    let inFlight = false
    // 慢提示单独计时，不等卡住的请求返回
    const slowTimer = setTimeout(() => setSlow(true), RETURN_SLOW_MS)
    const clearPoll = () => {
      if (pollTimer !== undefined) clearTimeout(pollTimer)
      pollTimer = undefined
    }
    async function check() {
      clearPoll()
      if (stopped || inFlight || document.hidden || !shouldPoll(openedAt, Date.now())) return
      inFlight = true
      try {
        const result = await getCheckoutReceipt({ data })
        if (stopped) return
        if (result.received) {
          stopped = true
          setReceived(true)
          clearTimeout(slowTimer)
          return
        }
      } catch {
        // 读取失败不打断等待，下一轮再查
      } finally {
        inFlight = false
      }
      if (!stopped && !document.hidden) pollTimer = setTimeout(() => void check(), RETURN_POLL_MS)
    }
    const onVisibilityChange = () => {
      if (document.hidden) clearPoll()
      else void check()
    }
    void check()
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      stopped = true
      clearTimeout(slowTimer)
      clearPoll()
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [queryKey])
  const status = returnStatus(received, slow)
  if (status === 'received') return <p role="status">{m.billing_return_received()}</p>
  if (status === 'checking') return <p role="status">{m.billing_return_checking()}</p>
  const [before, after = ''] = m.billing_return_slow({ email: supportEmail }).split(supportEmail)
  return (
    <p role="status">
      {before}
      <a className="underline" href={`mailto:${supportEmail}`}>
        {supportEmail}
      </a>
      {after}
    </p>
  )
}

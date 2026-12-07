// 付款回跳页：付款通知通常几秒内处理完，页面按本次结账编号查是否入账；
// 超过 RETURN_SLOW_MS 仍未到账时改为「慢了但不会丢、别重复付款」的说明，继续在后台查到 RETURN_STOP_MS。
export const RETURN_POLL_MS = 3_000
export const RETURN_SLOW_MS = 45_000
export const RETURN_STOP_MS = 10 * 60_000

export type ReturnStatus = 'checking' | 'received' | 'slow'

export function returnStatus(received: boolean, slow: boolean): ReturnStatus {
  if (received) return 'received'
  return slow ? 'slow' : 'checking'
}

/** 发下一次查询前核对截止时间：页面休眠后醒来也不会在截止之后再发 */
export function shouldPoll(openedAt: number, now: number): boolean {
  return now - openedAt < RETURN_STOP_MS
}

export interface ReturnSearch {
  provider?: string
  providerRef?: string
  token?: string
  subscription_id?: string
  canceled?: string
}

export type ReceiptQuery =
  | { slug: string; provider: 'stripe'; providerRef: string }
  | { slug: string; provider: 'paypal'; providerRef?: string; subscriptionId?: string }

/** 同一路由换了一笔结账时用它整页重新挂载：到账、确认与提示状态都不沿用上一笔 */
export function checkoutKey(slug: string, search: ReturnSearch) {
  return [
    slug,
    search.provider ?? '',
    search.providerRef ?? search.token ?? '',
    search.subscription_id ?? '',
  ].join(':')
}

/** PayPal 一次性订单（有 token、没有订阅编号）要先点「确认付款」capture，确认后才查到账 */
export function needsPayPalConfirm(search: ReturnSearch) {
  return (
    search.provider === 'paypal' &&
    search.canceled !== 'true' &&
    search.subscription_id === undefined &&
    Boolean(search.providerRef ?? search.token)
  )
}

/**
 * 回跳页查哪一笔：取消的不查；PayPal 一次性订单确认前不查；
 * Stripe 只按结账编号；PayPal 按订单或订阅编号。查不了时返回 null，页面显示原来的说明。
 */
export function receiptQuery(
  slug: string,
  search: ReturnSearch,
  confirmed: boolean,
): ReceiptQuery | null {
  if (search.canceled === 'true') return null
  const providerRef = search.providerRef ?? search.token
  if (search.provider === 'stripe')
    return search.providerRef ? { slug, provider: 'stripe', providerRef: search.providerRef } : null
  if (search.provider !== 'paypal') return null
  if (needsPayPalConfirm(search) && !confirmed) return null
  if (search.subscription_id)
    return { slug, provider: 'paypal', subscriptionId: search.subscription_id }
  return providerRef ? { slug, provider: 'paypal', providerRef } : null
}

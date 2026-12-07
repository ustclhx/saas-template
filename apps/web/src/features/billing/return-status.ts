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

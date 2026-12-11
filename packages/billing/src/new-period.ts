/**
 * PayPal 是否已收到新一期付款：最近一次付款不早于本地已付周期的结束（正好相等也算），且平台给出了新的期末。
 * 快照的账期开始就是最近一次付款的时间。不与本地账期开始比：付款通知入账时它是订阅开始或上一期结束，
 * 比付款早几分钟到几小时，会把同一笔付款当成续费。也不能只看期末变晚：暂停中的订阅没有付款，
 * 下次扣款日也会往后走。
 */
export function paidNewPeriod(
  paidUntil: Date,
  remote: { currentPeriodStart: Date | null; currentPeriodEnd: Date | null },
): boolean {
  return (
    remote.currentPeriodStart !== null &&
    remote.currentPeriodEnd !== null &&
    remote.currentPeriodStart >= paidUntil
  )
}

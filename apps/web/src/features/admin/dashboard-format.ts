import { m } from '../../paraglide-admin/messages.js'
import { templateConfig } from '../../server/template-config.ts'
import type { AdminDashboard, DashboardBucket, Money } from './dashboard.server.ts'
import { adminTimeParts } from './time.ts'

// 后台概况的格式化纯函数：不读数据库、不渲染，供 dashboard-view.tsx 与单测共用。

/** 每日汇总的触发时刻（UTC 小时），与 apps/jobs 的 '0 3 * * *' 一致；页脚换算到后台时区 */
const SUMMARY_HOUR_UTC = 3
export const DAY_MS = 86_400_000

export const at = (day: string) => new Date(`${day}T00:00:00.000Z`)

/** 金额最小单位换成主单位要除的数（USD 100、JPY 1） */
export function minorFactor(currency: string) {
  const digits =
    new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions()
      .maximumFractionDigits ?? 2
  return 10 ** digits
}

export function currenciesOf(dashboard: AdminDashboard): string[] {
  const set = new Set<string>()
  const add = (money: Money) => {
    for (const currency of Object.keys(money)) set.add(currency.toUpperCase())
  }
  add(dashboard.kpis.revenue.value)
  add(dashboard.kpis.revenue.previous)
  for (const row of dashboard.series) {
    add(row.revenueOneTime)
    add(row.revenueSubscription)
    add(row.refunds)
  }
  return set.size > 0 ? [...set].sort() : [templateConfig.billing.currency.toUpperCase()]
}

/** 按币种取金额（汇总里的币种键大小写与付款记录一致，这里不区分大小写） */
export function pick(money: Money, currency: string) {
  let total = 0
  for (const [key, amount] of Object.entries(money))
    if (key.toUpperCase() === currency) total += amount
  return total
}

/**
 * 收入柱两段的净额（最小单位）：退款先从同类收入扣（一次性退款扣一次性、订阅退款扣订阅），
 * 同类不够扣的再从另一类扣；扣成负数的段画 0。hasData 表示这一段有任何收入或退款，
 * 用来区分「柱高为 0 但有退款」与「没有业务数据」
 */
export function revenueSegments(row: DashboardBucket, currency: string) {
  const oneTime = pick(row.revenueOneTime, currency)
  const subscription = pick(row.revenueSubscription, currency)
  const oneTimeLeft = oneTime - pick(row.refundsOneTime, currency)
  const subscriptionLeft = subscription - pick(row.refundsSubscription, currency)
  return {
    oneTime: Math.max(0, oneTimeLeft + Math.min(0, subscriptionLeft)),
    subscription: Math.max(0, subscriptionLeft + Math.min(0, oneTimeLeft)),
    hasData: oneTime !== 0 || subscription !== 0 || pick(row.refunds, currency) !== 0,
  }
}

/**
 * 悬停提示的标题：按天时写「周几 月日」；90 天按周时一律写起止日期，
 * 末桶只含一天（最新汇总日是周一）时起止为同一天，仍看得出这是一周的一部分
 */
export function bucketTitle(
  row: Pick<DashboardBucket, 'start' | 'end'>,
  weekly: boolean,
  locale: string,
) {
  if (!weekly) {
    const date = at(row.start)
    // 中文与页脚同一写法：「12 月 8 日 周二」（Intl 给的是「12月8日周二」）
    if (locale.startsWith('zh')) {
      const weekday = new Intl.DateTimeFormat(locale, { weekday: 'short', timeZone: 'UTC' })
      return `${date.getUTCMonth() + 1} 月 ${date.getUTCDate()} 日 ${weekday.format(date)}`
    }
    return new Intl.DateTimeFormat(locale, {
      month: 'short',
      day: 'numeric',
      weekday: 'short',
      timeZone: 'UTC',
    }).format(date)
  }
  const short = new Intl.DateTimeFormat(locale, {
    month: '2-digit',
    day: '2-digit',
    timeZone: 'UTC',
  })
  // 只有一天的周（区间首尾截出来的）只写这一天，不写「12/10 – 12/10」
  if (row.start === row.end) return short.format(at(row.start))
  return `${short.format(at(row.start))} – ${short.format(at(row.end))}`
}

/**
 * 数字卡片走势线只画整段：90 天按周时去掉首尾不满 7 天的周（设计师：小走势线上画虚线也看不出，
 * 末尾掉下去反而像下跌）；按天时原样返回。没核实的段（null）也去掉，不画成 0
 */
export function fullSpark(
  spark: readonly (number | null)[],
  series: readonly Pick<DashboardBucket, 'partial'>[],
): number[] {
  return spark.filter((value, index): value is number => value !== null && !series[index]?.partial)
}

/** 负数用数学减号「−」，与涨跌「−20%」一致（Intl 输出的是连字符） */
export const minusSign = (text: string) => text.replace(/^-/, '−').replace(/^(\D*)-/, '$1−')

/**
 * 图表纵轴的紧凑写法（「30亿」「3B」「$1.2K」）：纵轴文字短，窄屏上坐标区不被挤窄，7 个日期不重叠；
 * 提示里仍写完整数字
 */
export function axisFormatter(locale: string, currency?: string) {
  const format = new Intl.NumberFormat(locale, {
    notation: 'compact',
    // 两个都写明：不同 Node / ICU 版本对紧凑货币写法的默认小数位不同（有的给出「$20.0」）
    minimumFractionDigits: 0,
    maximumFractionDigits: 1,
    ...(currency && { style: 'currency', currency, currencyDisplay: 'narrowSymbol' }),
  })
  return (value: number) => minusSign(format.format(value))
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/**
 * 后台时区里的日期（中文「12 月 9 日」，英文「Dec 9」）与「HH:mm」；时区换算与列表时间同一个函数
 * （time.ts 的 adminTimeParts）
 */
function zonedParts(date: Date, timeZone: string, locale: string) {
  const parts = adminTimeParts(date, timeZone)
  const month = Number(parts.month)
  const day = Number(parts.day)
  return {
    date: locale === 'zh' ? `${month} 月 ${day} 日` : `${MONTHS[month - 1]} ${day}`,
    time: `${parts.hour}:${parts.minute}`,
  }
}

function zoneName(timeZone: string) {
  return timeZone === 'Asia/Shanghai' ? m.admin_dashboard_zone_beijing() : timeZone
}

/** now 之后下一次汇总的 UTC 时刻；有夏令时的时区按这一天的偏移换算 */
export function nextSummaryRun(now: Date) {
  const run = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), SUMMARY_HOUR_UTC),
  )
  return run.getTime() > now.getTime() ? run : new Date(run.getTime() + DAY_MS)
}

/** 页脚：数据到 X 月 X 日 HH:mm（时区），每天 HH:mm 更新，按 UTC 自然日汇总（design 决策 9） */
export function dashboardFooter(
  dataThrough: string | null,
  timeZone: string,
  locale: string,
  now: Date,
) {
  const zone = zoneName(timeZone)
  const hour = zonedParts(nextSummaryRun(now), timeZone, locale).time
  if (!dataThrough) return m.admin_dashboard_footer_none({ hour, zone })
  const through = zonedParts(new Date(dataThrough), timeZone, locale)
  return m.admin_dashboard_footer({ date: through.date, time: through.time, zone, hour })
}

import { describe, expect, it } from 'vitest'
import { m } from '../../paraglide-admin/messages.js'
import { bucketCoverage, type DashboardBucket, groupDays } from './dashboard.server.ts'
import {
  axisFormatter,
  bucketTitle,
  dashboardFooter,
  fullSpark,
  minusSign,
  nextSummaryRun,
  revenueSegments,
} from './dashboard-format.ts'

const bucket = (patch: Partial<DashboardBucket>): DashboardBucket => ({
  start: '2026-12-07',
  end: '2026-12-07',
  days: 1,
  partial: false,
  registrations: 0,
  revenueOneTime: {},
  revenueSubscription: {},
  refunds: {},
  refundsOneTime: {},
  refundsSubscription: {},
  creditsConsumed: 0,
  creditsGranted: 0,
  generationsSucceeded: 0,
  generationsFailed: 0,
  ...patch,
})

describe('bucketTitle', () => {
  it('按周时只有一天的桶（最新汇总日是周一）只写这一天，整周写起止', () => {
    const monday = { start: '2026-12-07', end: '2026-12-07' }
    expect(bucketTitle(monday, true, 'en')).toBe('12/07')
    expect(bucketTitle({ start: '2026-11-30', end: '2026-12-06' }, true, 'en')).toBe(
      '11/30 – 12/06',
    )
    // 按天时仍是单日标题
    expect(bucketTitle(monday, false, 'en')).toBe('Mon, Dec 7')
    expect(bucketTitle(monday, false, 'zh')).toBe('12 月 7 日 周一')
  })
})

describe('dashboardFooter', () => {
  it('有夏令时的时区按下一次汇总当天的偏移换算更新时刻', () => {
    const summer = new Date('2026-07-01T12:00:00Z')
    const winter = new Date('2026-12-01T12:00:00Z')
    expect(dashboardFooter(null, 'America/New_York', 'en', summer)).toBe(
      m.admin_dashboard_footer_none({ hour: '23:00', zone: 'America/New_York' }),
    )
    expect(dashboardFooter(null, 'America/New_York', 'en', winter)).toBe(
      m.admin_dashboard_footer_none({ hour: '22:00', zone: 'America/New_York' }),
    )
  })

  it('下一次汇总取 now 之后最近的 03:00 UTC', () => {
    expect(nextSummaryRun(new Date('2026-03-08T02:59:00Z')).toISOString()).toBe(
      '2026-03-08T03:00:00.000Z',
    )
    expect(nextSummaryRun(new Date('2026-03-08T03:00:00Z')).toISOString()).toBe(
      '2026-03-09T03:00:00.000Z',
    )
  })
})

describe('revenueSegments', () => {
  it('退款先扣同类收入，不够再扣另一类', () => {
    const row = bucket({
      revenueOneTime: { USD: 1000 },
      revenueSubscription: { USD: 500 },
      refundsOneTime: { USD: 300 },
      refunds: { USD: 300 },
    })
    // 一次性退款不扣到订阅上
    expect(revenueSegments(row, 'USD')).toEqual({ oneTime: 700, subscription: 500, hasData: true })
    const overflow = bucket({
      revenueOneTime: { USD: 1000 },
      revenueSubscription: { USD: 500 },
      refundsSubscription: { USD: 800 },
      refunds: { USD: 800 },
    })
    expect(revenueSegments(overflow, 'USD')).toEqual({
      oneTime: 700,
      subscription: 0,
      hasData: true,
    })
  })

  it('只有退款时柱高为 0 但算有数据，没有任何金额时不算', () => {
    const refundOnly = bucket({ refundsOneTime: { usd: 2000 }, refunds: { usd: 2000 } })
    expect(revenueSegments(refundOnly, 'USD')).toEqual({
      oneTime: 0,
      subscription: 0,
      hasData: true,
    })
    expect(revenueSegments(bucket({}), 'USD').hasData).toBe(false)
  })
})

describe('minusSign', () => {
  it('负数金额的连字符换成数学减号，正数不变', () => {
    expect(minusSign('-$20')).toBe('−$20')
    expect(minusSign('-20,00 €')).toBe('−20,00 €')
    expect(minusSign('$20')).toBe('$20')
  })
})

describe('axisFormatter', () => {
  it('纵轴用紧凑写法：20 亿级的数不写成十几位（390 宽 7 个日期不重叠）', () => {
    expect(axisFormatter('en')(3_000_000_000)).toBe('3B')
    expect(axisFormatter('zh')(3_000_000_000)).toBe('30亿')
    expect(axisFormatter('en')(250)).toBe('250')
    expect(axisFormatter('en', 'USD')(1_500)).toBe('$1.5K')
    expect(axisFormatter('en', 'USD')(-20)).toBe('−$20')
  })
})

describe('groupDays', () => {
  it('按周时首尾截断的周只含区间内的天（据此标不完整），按天每天一组', () => {
    // 2026-09-10（周四）到 2026-12-09（周三）：首周 4 天、末周 3 天，中间整周 7 天
    const weeks = groupDays('2026-09-10', '2026-12-09', 'week')
    expect(weeks.map((days) => days.length)).toEqual([4, ...Array(12).fill(7), 3])
    expect(weeks.at(-1)).toEqual(['2026-12-07', '2026-12-08', '2026-12-09'])
    expect(groupDays('2026-12-03', '2026-12-09', 'day')).toHaveLength(7)
  })
})

describe('90 天视图的最新两周（与星期几无关）', () => {
  // e2e（admin-dashboard.spec.ts）取倒数第二周验证「起止两个日期」：这里固定日期证明它在每个星期几都是整周。
  // 汇总截止到昨天，所以「今天是周二」就是最新一周只有周一这 1 天。
  const lastTwo = (end: string) => {
    const weeks = groupDays(addDaysUtc(end, -89), end, 'week')
    return weeks.slice(-2).map((days) => ({ start: days[0] ?? '', end: days.at(-1) ?? '' }))
  }
  const addDaysUtc = (day: string, offset: number) =>
    new Date(Date.parse(`${day}T00:00:00.000Z`) + offset * 86_400_000).toISOString().slice(0, 10)

  it('今天是周二（截止周一）：最新周 1 天只写一个日期，倒数第二周是整周起止', () => {
    const [previous, latest] = lastTwo('2026-12-07')
    expect(bucketTitle(latest as DashboardBucket, true, 'en')).toBe('12/07')
    expect(bucketTitle(previous as DashboardBucket, true, 'en')).toBe('11/30 – 12/06')
  })

  it('截止周日：最新周与倒数第二周都是整周起止', () => {
    const [previous, latest] = lastTwo('2026-12-06')
    expect(bucketTitle(latest as DashboardBucket, true, 'en')).toBe('11/30 – 12/06')
    expect(bucketTitle(previous as DashboardBucket, true, 'en')).toBe('11/23 – 11/29')
  })
})

describe('fullSpark', () => {
  it('去掉不满一周的首尾两点，按天原样', () => {
    const weekly = [true, false, false, true].map((partial) => ({ partial }))
    expect(fullSpark([1, 2, 3, 0], weekly)).toEqual([2, 3])
    expect(fullSpark([1, 2], [{ partial: false }, { partial: false }])).toEqual([1, 2])
  })
})

describe('bucketCoverage', () => {
  it('首个有数据的周从首个汇总日算起（跨年），起止不变；之后的整周与按天不受影响', () => {
    // 首日 2026-12-31（周四）、末日 2027-01-10：12-28 至 01-03 那周只有 4 天有数据
    const weeks = groupDays('2026-10-13', '2027-01-10', 'week')
    const firstWeek = weeks.find((days) => days.includes('2026-12-31')) ?? []
    expect(firstWeek[0]).toBe('2026-12-28')
    expect(bucketCoverage(firstWeek, '2026-12-31', 'week')).toEqual({ days: 4, partial: true })
    const lastWeek = weeks.at(-1) ?? []
    expect(bucketCoverage(lastWeek, '2026-12-31', 'week')).toEqual({ days: 7, partial: false })
    // 首日正好是周一、或还没有任何数据：按桶本身的天数
    expect(bucketCoverage(lastWeek, '2027-01-04', 'week')).toEqual({ days: 7, partial: false })
    expect(bucketCoverage(firstWeek, null, 'week')).toEqual({ days: 7, partial: false })
    expect(bucketCoverage(['2026-12-31'], '2026-12-31', 'day')).toEqual({ days: 1, partial: false })
  })
})

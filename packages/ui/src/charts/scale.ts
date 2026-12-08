// 图表的纯函数：纵轴上限、按 ISO 周合并、较上期变化。不依赖 React 与本目录以外的模块，
// 总控台按 design 决策 7 原样复制 src/charts/ 使用。

/** 纵轴上限可取的「好看」倍数（× 10 的整数次幂），中线取一半时仍是整齐的数 */
const NICE_STEPS = [1, 1.2, 1.6, 2, 3, 4, 5, 6, 8, 10] as const

/** 最高点上方留出的空间：柱子顶端不贴着上边框 */
const HEADROOM = 1.08

/**
 * 纵轴上限：在最大值上方留 8% 空间后，取不小于它的最近一档好看的数。
 * 没有数据或全为 0、负数时返回 4（坐标框照常画出 0 / 2 / 4）。
 */
export function niceMax(max: number): number {
  if (!Number.isFinite(max) || max <= 0) return 4
  const target = max * HEADROOM
  const pow = 10 ** Math.floor(Math.log10(target))
  for (const step of NICE_STEPS) {
    // 浮点误差：0.1 × 3 这类乘积可能略大于目标值
    const value = Number((step * pow).toPrecision(12))
    if (target <= value) return value
  }
  return 10 * pow
}

export interface WeekBucket<T> {
  /** 本桶第一天（YYYY-MM-DD）；区间首尾不满一周时是实际的第一天，不是周一 */
  readonly start: string
  /** 本桶最后一天（YYYY-MM-DD） */
  readonly end: string
  /** 本桶覆盖的天数（1–7） */
  readonly days: number
  readonly items: readonly T[]
}

const DAY_MS = 86_400_000

function utcDay(date: string): number {
  const time = Date.parse(`${date.slice(0, 10)}T00:00:00Z`)
  if (Number.isNaN(time)) throw new RangeError(`不是 YYYY-MM-DD 日期：${date}`)
  return time
}

/** 所在 ISO 周（周一开始）的周一，YYYY-MM-DD */
export function isoWeekStart(date: string): string {
  const time = utcDay(date)
  const weekday = (new Date(time).getUTCDay() + 6) % 7
  return new Date(time - weekday * DAY_MS).toISOString().slice(0, 10)
}

/**
 * 按 ISO 周（UTC，周一开始）把按天的数据分桶，保持输入顺序（输入应按日期升序）。
 * 只负责分组；合并方式（相加、比率先合并分子分母再除）由调用方对 items 决定。
 */
export function bucketByWeek<T>(items: readonly T[], dateOf: (item: T) => string): WeekBucket<T>[] {
  const buckets: { week: string; start: string; end: string; items: T[] }[] = []
  for (const item of items) {
    const date = dateOf(item).slice(0, 10)
    const week = isoWeekStart(date)
    const last = buckets.at(-1)
    if (last && last.week === week) {
      last.items.push(item)
      if (date < last.start) last.start = date
      if (date > last.end) last.end = date
    } else {
      buckets.push({ week, start: date, end: date, items: [item] })
    }
  }
  return buckets.map(({ start, end, items: grouped }) => ({
    start,
    end,
    days: Math.round((utcDay(end) - utcDay(start)) / DAY_MS) + 1,
    items: grouped,
  }))
}

export type DeltaDirection = 'up' | 'down' | 'flat'

export interface Delta {
  readonly direction: DeltaDirection
  /** 带符号的数字：比例为「+18%」，百分点为「−0.4」（单位由调用方的文案加上） */
  readonly text: string
}

export interface FormatDeltaOptions {
  /** ratio：较上期的相对变化（默认）；points：两个比率之差，单位为百分点 */
  readonly mode?: 'ratio' | 'points'
  /** 数字格式的语言，默认 en（千分位与小数点） */
  readonly locale?: string
}

/** 负号用数学减号（U+2212），与设计稿一致，宽度与加号相同 */
const MINUS = '−'

/**
 * 较上期的变化。ratio 模式下上期为 0（或无数据）时没有可比的基数，返回 null（页面显示「—」）；
 * points 模式下 current、previous 是 0–1 的比率，任一为 null 时返回 null。
 */
export function formatDelta(
  current: number | null,
  previous: number | null,
  options: FormatDeltaOptions = {},
): Delta | null {
  if (current === null || previous === null) return null
  if (!Number.isFinite(current) || !Number.isFinite(previous)) return null
  const mode = options.mode ?? 'ratio'
  let value: number
  if (mode === 'points') {
    value = (current - previous) * 100
  } else {
    if (previous === 0) return null
    value = ((current - previous) / Math.abs(previous)) * 100
  }
  const digits = mode === 'points' || Math.abs(value) < 10 ? 1 : 0
  const rounded = Number(value.toFixed(digits))
  const number = new Intl.NumberFormat(options.locale ?? 'en', {
    maximumFractionDigits: digits,
  }).format(Math.abs(rounded))
  if (rounded === 0) return { direction: 'flat', text: mode === 'points' ? '0' : '0%' }
  const sign = rounded > 0 ? '+' : MINUS
  return {
    direction: rounded > 0 ? 'up' : 'down',
    text: `${sign}${number}${mode === 'points' ? '' : '%'}`,
  }
}

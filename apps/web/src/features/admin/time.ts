import { templateConfig } from '../../server/template-config.ts'

/**
 * 后台时间显示（admin-charts-console 决策 9）：一律按 `template.config.ts` 的 `admin.timeZone` 换算，
 * 服务端与浏览器用同一个函数、同一个时区，水合前后输出一致。每日汇总仍按 UTC 日切分，与这里无关。
 * 后台路由与页面组件不直接用 toISOString / toLocaleString 显示时间（scripts/check-admin-copy.mjs 守着）。
 */

type DateInput = Date | string | number | null | undefined

const formatters = new Map<string, Intl.DateTimeFormat>()
/** 时刻在后台时区里的年月日时分（两位数字的字符串）；概况页页脚等需要别的写法时也从这里换算 */
export function adminTimeParts(date: Date, timeZone: string = templateConfig.admin.timeZone) {
  return partsOf(date, timeZone)
}
function partsOf(date: Date, timeZone: string) {
  let format = formatters.get(timeZone)
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
    formatters.set(timeZone, format)
  }
  const parts: Record<string, string> = {}
  for (const part of format.formatToParts(date)) parts[part.type] = part.value
  return {
    year: parts.year ?? '',
    month: parts.month ?? '',
    day: parts.day ?? '',
    hour: parts.hour ?? '',
    minute: parts.minute ?? '',
  }
}

function toDate(value: DateInput): Date | null {
  if (value === null || value === undefined || value === '') return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

/**
 * 判断「今年」的参照时刻，每个后台请求只取一次：服务端在请求存储里固定（adminRequestNow，路由取数时的
 * getAdminViewer 与之后的服务端渲染读同一份）；浏览器端用 getAdminViewer 随后台布局数据传来的这个值
 * （后台布局在渲染前写入），不用浏览器自己的时钟。否则在 12-31 23:59 取数、次年 01-01 渲染或水合时，
 * 同一条记录一边不带年份、一边带年份，水合不一致。
 */
let referenceNow: number | undefined
export function applyAdminReferenceTime(now: number): void {
  // 服务端多个请求共用模块，不写模块变量；服务端的参照时刻在请求存储里
  if (typeof window !== 'undefined') referenceNow = now
}
/**
 * 服务端读请求参照时刻的方式，由 request-time.server.ts 装载时登记（本文件不引服务端模块，浏览器包与
 * 整体替换框架模块的测试都不受影响）。没有登记或不在后台请求里时按当前时钟
 */
let serverReference: () => number | undefined = () => undefined
export function registerAdminServerReference(read: () => number | undefined): void {
  serverReference = read
}
const currentReference = () => new Date(referenceNow ?? serverReference() ?? Date.now())

/** 列表与详情里的时间：「MM-DD HH:mm」，不是今年（按后台时区算）的带上年份「YYYY-MM-DD HH:mm」；空值为「—」 */
export function formatDateTime(
  value: DateInput,
  { now = currentReference(), timeZone = templateConfig.admin.timeZone } = {},
): string {
  const date = toDate(value)
  if (!date) return '—'
  const at = partsOf(date, timeZone)
  const time = `${at.month}-${at.day} ${at.hour}:${at.minute}`
  return at.year === partsOf(now, timeZone).year ? time : `${at.year}-${time}`
}

/** 只要日期时（如令牌到期日）：「YYYY-MM-DD」，按后台时区；空值为「—」 */
export function formatDate(value: DateInput, { timeZone = templateConfig.admin.timeZone } = {}) {
  const date = toDate(value)
  if (!date) return '—'
  const at = partsOf(date, timeZone)
  return `${at.year}-${at.month}-${at.day}`
}

/** 导出表格里的时间：总是带年份「YYYY-MM-DD HH:mm」，按后台时区；空值为空串 */
export function formatExportDateTime(
  value: DateInput,
  { timeZone = templateConfig.admin.timeZone } = {},
): string {
  const date = toDate(value)
  if (!date) return ''
  const at = partsOf(date, timeZone)
  return `${at.year}-${at.month}-${at.day} ${at.hour}:${at.minute}`
}

/** 日期时间输入框（`<input type="datetime-local">`，按浏览器本地时间）的值转成提交给服务端的时间串 */
export function dateTimeInputToIso(value: string): string | null {
  return value ? new Date(value).toISOString() : null
}

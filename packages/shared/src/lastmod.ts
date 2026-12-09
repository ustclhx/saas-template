// 站点地图 lastmod 的格式与比较：内容字段、站点地图输出和发版 IndexNow 增量提交共用这一份。

const LASTMOD =
  /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(?:Z|([+-])(\d{2}):(\d{2})))?$/

function parts(value: string) {
  const match = LASTMOD.exec(value)
  if (!match) return undefined
  const [, year, month, day, hour, minute, second, fraction, sign, zoneHour, zoneMinute] = match
  return {
    year: Number(year),
    month: Number(month),
    day: Number(day),
    hour: Number(hour ?? 0),
    minute: Number(minute ?? 0),
    second: Number(second ?? 0),
    // 小数秒按原文保留全部位数，去掉末尾的 0（.5 与 .500 是同一时刻）
    fraction: (fraction ?? '').replace(/0+$/, ''),
    offsetMinutes: (sign === '-' ? -1 : 1) * (Number(zoneHour ?? 0) * 60 + Number(zoneMinute ?? 0)),
    zoneHour: Number(zoneHour ?? 0),
    zoneMinute: Number(zoneMinute ?? 0),
  }
}

/** UTC 毫秒时间戳；用 setUTCFullYear 设年份，避免 Date.UTC 把 0–99 年当成 1900+ 年 */
function utc(year: number, month: number, day: number, hour = 0, minute = 0, second = 0): number {
  const date = new Date(Date.UTC(2000, month - 1, day, hour, minute, second))
  date.setUTCFullYear(year, month - 1, day)
  return date.getTime()
}

/** lastmod 是否为真实存在的日历日期（W3C Datetime 的日期或带时区的时间戳） */
export function validLastmod(value: string): boolean {
  const p = parts(value)
  if (!p) return false
  const days = new Date(utc(p.year, p.month + 1, 0)).getUTCDate()
  return (
    p.month >= 1 &&
    p.month <= 12 &&
    p.day >= 1 &&
    p.day <= days &&
    p.hour <= 23 &&
    p.minute <= 59 &&
    p.second <= 59 &&
    p.zoneHour <= 23 &&
    p.zoneMinute <= 59
  )
}

/** 带时间的 lastmod 换算成 UTC 整秒加原文小数秒，不经过毫秒精度的 Date.parse，任意位数的小数秒都能区分 */
function instant(value: string): string {
  const p = parts(value)
  if (!p) return value
  const seconds =
    utc(p.year, p.month, p.day, p.hour, p.minute, p.second) / 1000 - p.offsetMinutes * 60
  return `${seconds}.${p.fraction}`
}

/** 纯日期按日历日比较；都带时间按实际时刻比较；一个纯日期一个带时间时比日期部分（各自按自己写的日期） */
export function lastmodChanged(before: string, after: string): boolean {
  const hasTime = (v: string) => v.includes('T')
  if (hasTime(before) && hasTime(after)) return instant(before) !== instant(after)
  return before.slice(0, 10) !== after.slice(0, 10)
}

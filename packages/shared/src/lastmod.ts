// 站点地图 lastmod 的格式与比较：内容字段、站点地图输出和发版 IndexNow 增量提交共用这一份。

const LASTMOD =
  /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-](\d{2}):(\d{2})))?$/

/** lastmod 是否为真实存在的日历日期（W3C Datetime 的日期或带时区的时间戳） */
export function validLastmod(value: string): boolean {
  const match = LASTMOD.exec(value)
  if (!match) return false
  const [
    ,
    year,
    month,
    day,
    hour = '0',
    minute = '0',
    second = '0',
    zoneHour = '0',
    zoneMinute = '0',
  ] = match.map((part) => part ?? undefined)
  const days = new Date(Date.UTC(Number(year), Number(month), 0)).getUTCDate()
  return (
    Number(month) >= 1 &&
    Number(month) <= 12 &&
    Number(day) >= 1 &&
    Number(day) <= days &&
    Number(hour) <= 23 &&
    Number(minute) <= 59 &&
    Number(second) <= 59 &&
    Number(zoneHour) <= 23 &&
    Number(zoneMinute) <= 59
  )
}

/** 纯日期按日历日比较；都带时间按实际时刻比较；一个纯日期一个带时间时比日期部分（各自按自己写的日期） */
export function lastmodChanged(before: string, after: string): boolean {
  const hasTime = (v: string) => v.includes('T')
  if (hasTime(before) && hasTime(after)) return Date.parse(before) !== Date.parse(after)
  return before.slice(0, 10) !== after.slice(0, 10)
}

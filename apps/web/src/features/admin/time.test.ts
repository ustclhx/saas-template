import { describe, expect, it } from 'vitest'
import { formatDate, formatDateTime, formatExportDateTime } from './time.ts'

const now = new Date('2026-12-09T03:00:00Z')

describe('后台时间按后台时区显示', () => {
  it('今年显示「月-日 时:分」，跨年带年份，按时区换算', () => {
    const shanghai = { now, timeZone: 'Asia/Shanghai' }
    expect(formatDateTime('2026-12-08T07:30:00Z', shanghai)).toBe('12-08 15:30')
    // UTC 当天 16:30 在北京已是次日
    expect(formatDateTime(new Date('2026-12-08T16:30:00Z'), shanghai)).toBe('12-09 00:30')
    expect(formatDateTime('2025-12-31T15:59:00Z', shanghai)).toBe('2025-12-31 23:59')
    // 是否今年也按后台时区判断：UTC 去年最后一刻在北京已是今年
    expect(formatDateTime('2025-12-31T16:00:00Z', shanghai)).toBe('01-01 00:00')
    expect(formatDateTime('2026-12-08T07:30:00Z', { now, timeZone: 'UTC' })).toBe('12-08 07:30')
  })

  it('空值与无效值显示「—」，午夜是 00 不是 24', () => {
    expect(formatDateTime(null)).toBe('—')
    expect(formatDateTime(undefined)).toBe('—')
    expect(formatDateTime('not a date')).toBe('—')
    expect(formatDateTime('2026-12-08T16:00:00Z', { now, timeZone: 'Asia/Shanghai' })).toBe(
      '12-09 00:00',
    )
  })

  it('默认时区来自模板配置（母版为北京时间）', () => {
    expect(formatDateTime('2026-03-01T00:00:00Z', { now })).toBe('03-01 08:00')
  })

  it('日期与导出时间总带年份', () => {
    expect(formatDate('2026-12-08T16:30:00Z', { timeZone: 'Asia/Shanghai' })).toBe('2026-12-09')
    expect(formatExportDateTime('2026-12-08T07:30:00Z', { timeZone: 'Asia/Shanghai' })).toBe(
      '2026-12-08 15:30',
    )
    expect(formatExportDateTime(null)).toBe('')
  })
})

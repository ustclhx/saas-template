import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  applyAdminReferenceTime,
  formatDate,
  formatDateTime,
  formatExportDateTime,
} from './time.ts'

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

describe('跨年那一刻服务端渲染与浏览器水合一致', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('浏览器端按服务端传来的参照时刻判断「今年」，不用自己的时钟', () => {
    const record = '2026-12-31T15:59:59Z' // 北京时间 2026-12-31 23:59:59
    const timeZone = 'Asia/Shanghai'
    vi.useFakeTimers()
    // 服务端：北京时间 12-31 23:59:59 渲染
    vi.setSystemTime(new Date(record))
    const server = formatDateTime(record, { timeZone })
    const reference = Date.now()
    expect(server).toBe('12-31 23:59')
    // 浏览器：次年 01-01 00:00:01 才水合
    vi.stubGlobal('window', {})
    vi.setSystemTime(new Date('2026-12-31T16:00:01Z'))
    expect(formatDateTime(record, { timeZone })).toBe('2026-12-31 23:59')
    applyAdminReferenceTime(reference)
    expect(formatDateTime(record, { timeZone })).toBe(server)
  })
})

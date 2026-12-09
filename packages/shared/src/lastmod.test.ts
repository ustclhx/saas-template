import { describe, expect, it } from 'vitest'
import { lastmodChanged, validLastmod } from './lastmod.ts'

describe('站点地图 lastmod', () => {
  it('只认真实存在的日期和合法时区', () => {
    expect(validLastmod('2026-12-09')).toBe(true)
    expect(validLastmod('2026-12-09T08:30+08:00')).toBe(true)
    expect(validLastmod('2026-02-30')).toBe(false)
    expect(validLastmod('2026-12-09T08:30+25:00')).toBe(false)
    expect(validLastmod('2026-13-01')).toBe(false)
  })
  it('同一时刻换了时区写法不算改动；纯日期按日历日比较', () => {
    expect(lastmodChanged('2026-12-09T08:30+08:00', '2026-12-09T00:30:00Z')).toBe(false)
    expect(lastmodChanged('2026-12-09T08:30+08:00', '2026-12-09T09:30+08:00')).toBe(true)
    expect(lastmodChanged('2026-12-09', '2026-12-09')).toBe(false)
    expect(lastmodChanged('2026-12-09', '2026-12-10')).toBe(true)
  })
  it('0–99 年按公元纪年换算，不被当成 1900+ 年', () => {
    expect(lastmodChanged('0099-12-31T23:00:00Z', '0100-01-01T00:00:00+01:00')).toBe(false)
    expect(lastmodChanged('0099-12-31T23:00:00Z', '0099-12-31T23:00:01Z')).toBe(true)
    expect(validLastmod('0000-02-29')).toBe(true)
    expect(validLastmod('1900-02-29')).toBe(false)
  })
  it('小数秒按完整精度比较，不在毫秒处截断', () => {
    expect(lastmodChanged('2026-12-09T00:00:00.0001Z', '2026-12-09T00:00:00.0002Z')).toBe(true)
    expect(lastmodChanged('2026-12-09T00:00:00.5Z', '2026-12-09T08:00:00.500+08:00')).toBe(false)
    expect(lastmodChanged('2026-12-09T00:00:00Z', '2026-12-09T00:00:00.000Z')).toBe(false)
    expect(
      lastmodChanged('2026-12-09T23:59:59.9999999-01:00', '2026-12-10T00:59:59.9999999Z'),
    ).toBe(false)
  })
})

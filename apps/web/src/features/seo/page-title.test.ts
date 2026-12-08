import { describe, expect, it } from 'vitest'
import { displayWidth, fitsWithBrand, withBrand } from './page-title.ts'

describe('页面标题加站名', () => {
  it('放得下就加站名', () => {
    expect(withBrand('Short page', 'Acme')).toBe('Short page | Acme')
  })
  it('加了会超过 60 个显示宽度就不加', () => {
    const long = 'Life Path Number 7: Inquiry, Privacy, and Thoughtful Connection'
    expect(withBrand(long, 'Arcanumber')).toBe(long)
    const exact = 'x'.repeat(60 - ' | Acme'.length)
    expect(withBrand(exact, 'Acme')).toBe(`${exact} | Acme`)
    expect(withBrand(`${exact}y`, 'Acme')).toBe(`${exact}y`)
  })
  it('中文按一字两宽算', () => {
    expect(displayWidth('八字命盘')).toBe(8)
    const zh = '每日干支查询与今日宜忌，一步一步带你看懂自己的八字命盘'
    expect(withBrand(zh, '干支日')).toBe(zh)
    expect(withBrand('短标题页', '干支日')).toBe('短标题页 | 干支日')
  })
  it('标题就是站名时不重复', () => {
    expect(withBrand('Acme', 'Acme')).toBe('Acme')
  })
  it('计宽前连续空白算一个，与体检一致', () => {
    // 原样宽 62，连续空白算一个后宽 57，应当加站名
    const t = `${'x'.repeat(50)}      y`
    expect(withBrand(t, 'Ab')).toBe(`${t} | Ab`)
  })
  it('计宽前首尾空白不算，与体检一致', () => {
    // 原样宽 63，只把连续空白算一个时宽 61，再去掉开头空白后宽 60，应当加站名
    const t = `   ${'x'.repeat(55)}`
    expect(withBrand(t, 'Ab')).toBe(`${t} | Ab`)
  })
  it('已拼好的完整标题末尾空白不算', () => {
    // 末尾三个空格：只合并连续空白时宽 61，去掉末尾空白后宽 60，放得下
    expect(fitsWithBrand(`${'x'.repeat(60)}   `)).toBe(true)
    expect(fitsWithBrand(`${'x'.repeat(61)}`)).toBe(false)
  })
  it('项目可以换分隔符', () => {
    expect(withBrand('短页', '干支日', { separator: '｜' })).toBe('短页｜干支日')
  })
})

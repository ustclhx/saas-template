// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { ColorParseError, contrast, parse, type Rgba } from '../tools/contrast.mjs'

// tools/contrast.mjs 的颜色解析与对比度：预设测试与 brand.css 检查（scripts/check-brand-contrast.mjs）共用
const close = (actual: Rgba, expected: Rgba, digits = 3) => {
  actual.forEach((v, i) => {
    expect(v, `通道 ${i}`).toBeCloseTo(expected[i] as number, digits)
  })
}

describe('parse', () => {
  it('hex 的 3、4、6、8 位写法', () => {
    close(parse('#abc', {}), parse('#aabbcc', {}))
    close(parse('#abc8', {}), [0xaa / 255, 0xbb / 255, 0xcc / 255, 0x88 / 255])
    close(parse('#AABBCC80', {}), [0xaa / 255, 0xbb / 255, 0xcc / 255, 0x80 / 255])
  })

  it('rgb() / rgba()：现代与逗号写法、百分比、alpha', () => {
    const red: Rgba = [1, 0, 0, 0.5]
    close(parse('rgba(255, 0, 0, 0.5)', {}), red)
    close(parse('rgb(255,0,0,.5)', {}), red)
    close(parse('rgb(255 0 0 / 50%)', {}), red)
    close(parse('rgb(100% 0% 0% / 0.5)', {}), red)
    close(parse('rgba(255 0 0)', {}), [1, 0, 0, 1])
  })

  it('hsl() / hsla()', () => {
    close(parse('hsl(0 100% 50%)', {}), [1, 0, 0, 1])
    close(parse('hsl(120, 100%, 25%)', {}), [0, 0.5, 0, 1])
    close(parse('hsla(240deg 100% 50% / 25%)', {}), [0, 0, 1, 0.25])
    close(parse('hsl(0.5turn 100% 50%)', {}), [0, 1, 1, 1])
  })

  it('oklch() / oklab()：百分比与 alpha', () => {
    close(parse('oklch(100% 0 0)', {}), [1, 1, 1, 1])
    close(parse('oklch(0 0 0 / 50%)', {}), [0, 0, 0, 0.5])
    // sRGB 红色的 oklch 近似值，取两位精度
    close(parse('oklch(62.8% 0.2577 29.23)', {}), [1, 0, 0, 1], 2)
    close(parse('oklch(0.628 64.4% 29.23deg / 0.5)', {}), [1, 0, 0, 0.5], 2)
    close(parse('oklab(1 0 0)', {}), [1, 1, 1, 1])
  })

  it('var() 的默认值只在变量未定义时使用', () => {
    close(parse('var(--x, #fff)', {}), [1, 1, 1, 1])
    close(parse('var(--x, #fff)', { '--x': '#000' }), [0, 0, 0, 1])
    close(parse('var(--x, var(--y, rgb(0 0 255)))', {}), [0, 0, 1, 1])
  })

  it('color-mix：百分比写在任一侧、缺省 50%、合计不足 100% 时降低不透明度', () => {
    close(
      parse('color-mix(in srgb, #000 25%, #fff)', {}),
      parse('color-mix(in srgb, #000, #fff 75%)', {}),
    )
    close(parse('color-mix(in srgb, rgb(255, 0, 0), #00f)', {}), [0.5, 0, 0.5, 1])
    close(parse('color-mix(in srgb, #f00 20%, #00f 20%)', {}), [0.5, 0, 0.5, 0.4])
  })

  it('无法解析的写法抛出 ColorParseError，并指出变量名', () => {
    for (const value of [
      'light-dark(#fff, #000)',
      'rgb(var(--r) 0 0)',
      '#ggg',
      'rgb(1 2)',
      'hsl(0, 0% 50%)',
      'oklch(from red l c h)',
      'color(display-p3 1 0 0)',
      'red',
    ]) {
      let error: unknown
      try {
        parse('var(--brand)', { '--brand': value })
      } catch (e) {
        error = e
      }
      expect(error, value).toBeInstanceOf(ColorParseError)
      expect((error as ColorParseError).variable, value).toBe('--brand')
      expect((error as ColorParseError).value, value).toBe(value)
    }
    expect(() => parse('var(--missing)', {})).toThrow('未定义的变量 --missing')
  })
})

describe('contrast', () => {
  it('半透明底色叠在页面背景上，而不是叠在白色上', () => {
    const white: Rgba = [1, 1, 1, 1]
    const glass: Rgba = [1, 1, 1, 0.06]
    const darkPage: Rgba = [0.04, 0.04, 0.04, 1]
    expect(contrast(white, glass)).toBeCloseTo(1, 5)
    expect(contrast(white, glass, darkPage)).toBeGreaterThan(10)
    // 不透明底色不受页面背景影响
    expect(contrast(white, [0, 0, 0, 1], darkPage)).toBeCloseTo(21, 5)
  })
})

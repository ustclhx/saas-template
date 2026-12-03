// @vitest-environment node
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { badgeColors } from '../src/components/badge.tsx'
import { UI_PRESETS } from '../src/index.ts'
import { statusTone } from '../src/lib/status-tone.ts'
import {
  badgeColorsFromSource,
  block,
  checks,
  statusTonesFromSource,
  stripComments,
} from '../tools/contrast.mjs'

// 主题预设的对比度：从 globals.css 与 presets/*.css 读取变量，按「基线 → 预设」「浅色 → .dark」的层叠顺序
// 解析，半透明色与 color-mix 先与底色混合，再按 WCAG 相对亮度计算。正文 ≥ 4.5:1，焦点环 ≥ 3:1。
// 解析、混色与检查组合在 tools/contrast.mjs，与 brand.css 检查（scripts/check-brand-contrast.mjs）共用。
const styles = new URL('../src/styles/', import.meta.url)
const read = (name: string) => readFileSync(new URL(name, styles), 'utf8')

/** 规则块所在的 @layer 名；不在任何 layer 中时返回 null */
function layerOf(css: string, selector: string): string | null {
  const text = stripComments(css)
  const stack: string[] = []
  let start = 0
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '{') {
      const prelude = (text.slice(start, i).split(';').at(-1) ?? '').trim()
      if (prelude === selector) return stack.find((p) => p.startsWith('@layer'))?.slice(7) ?? null
      stack.push(prelude)
      start = i + 1
    } else if (text[i] === '}') {
      stack.pop()
      start = i + 1
    }
  }
  throw new Error(`未找到规则 ${selector}`)
}

describe('主题预设', () => {
  const globals = read('globals.css')

  it('四个预设都有样式文件，以 layer(base) 导入；基线变量也在 base 层，brand.css 不分层即可覆盖', () => {
    expect([...UI_PRESETS]).toEqual(['neutral', 'blue', 'violet', 'green'])
    for (const preset of UI_PRESETS) {
      expect(globals).toContain(`@import "./presets/${preset}.css" layer(base);`)
      expect(read(`presets/${preset}.css`)).toContain(`:root[data-preset="${preset}"]`)
      // 预设只换颜色，不改圆角
      expect(read(`presets/${preset}.css`)).not.toMatch(/--radius\s*:/)
    }
    expect(layerOf(globals, ':root')).toBe('base')
    expect(layerOf(globals, '.dark')).toBe('base')
  })

  it('检查脚本从 badge.tsx 源码读到的 badgeColors 与组件导出一致', () => {
    const source = readFileSync(new URL('../src/components/badge.tsx', import.meta.url), 'utf8')
    expect(badgeColorsFromSource(source)).toEqual(badgeColors)
  })

  // 状态配色只经 statusTone 检查：源码解析出的项与导出一致，且每项都解析成了文字色与淡底
  const statusTones = statusTonesFromSource(
    readFileSync(new URL('../src/lib/status-tone.ts', import.meta.url), 'utf8'),
  )
  it('检查脚本从 status-tone.ts 源码读到的状态配色与导出一致', () => {
    expect(Object.keys(statusTones)).toEqual(Object.keys(statusTone))
    expect(statusTones.success).toEqual({
      fg: '--success-text',
      bg: '--success',
      light: 0.1,
      dark: 0.15,
    })
  })

  it('状态配色只接受可检查的类名', () => {
    expect(() =>
      statusTonesFromSource(
        "export const statusTone = {\n  x: 'bg-success/10 text-success ring-1',\n}",
      ),
    ).toThrow(/ring-1/)
  })

  for (const preset of UI_PRESETS) {
    for (const mode of ['light', 'dark'] as const) {
      it(`${preset} ${mode}：正文 ≥ 4.5:1，焦点环 ≥ 3:1`, () => {
        const css = read(`presets/${preset}.css`)
        const light = block(css, `:root[data-preset="${preset}"]`)
        const dark = block(css, `:root[data-preset="${preset}"].dark`)
        const vars = {
          ...block(globals, ':root'),
          ...light,
          ...(mode === 'dark' ? { ...block(globals, '.dark'), ...dark } : {}),
        }
        // 预设的浅色值在暗色下仍会生效（选择器优先级更高），颜色必须逐项给出暗色值
        if (mode === 'dark') {
          for (const name of Object.keys(light).filter((n) => n !== '--ui-preset')) {
            expect(dark).toHaveProperty(name)
          }
        }
        for (const check of checks(vars, mode, badgeColors, statusTones)) {
          expect(check.error, check.name).toBeUndefined()
          const ratio = check.ratio ?? 0
          expect(ratio, `${check.name} = ${ratio.toFixed(2)}`).toBeGreaterThanOrEqual(check.min)
        }
      })
    }
  }
})

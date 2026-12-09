import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

// openspec admin-charts-console tasks.md 2.2 守卫：src/charts 不用 Tailwind 类名、不引目录外模块（总控台原样复制）、
// 样式只用 CSS 变量，动效只在没有要求减少动态效果时开启
const DIR = join(import.meta.dirname, '../src/charts')
const files = readdirSync(DIR)
const sources = files
  .filter((file) => /\.tsx?$/.test(file))
  .map((file) => [file, readFileSync(join(DIR, file), 'utf8')] as const)
const css = readFileSync(join(DIR, 'charts.css'), 'utf8')

/** className 中出现的全部类名：属性值为字符串，或花括号里（按括号配对取完整表达式）的字符串与模板字面量 */
function classNames(source: string): string[] {
  const names: string[] = []
  const add = (text: string) => names.push(...text.split(/\s+/).filter(Boolean))
  for (const match of source.matchAll(/className=(["{])/g)) {
    let index = (match.index ?? 0) + match[0].length
    if (match[1] === '"') {
      add(source.slice(index, source.indexOf('"', index)))
      continue
    }
    let depth = 1
    const start = index
    while (index < source.length && depth > 0) {
      if (source[index] === '{') depth++
      else if (source[index] === '}') depth--
      index++
    }
    const expression = source.slice(start, index - 1)
    for (const literal of expression.matchAll(/'([^']*)'|"([^"]*)"|`([^`]*)`/g)) {
      // 比较运算的另一侧（kind === 'line'）不是类名
      if (/[=!]==\s*$/.test(expression.slice(0, literal.index))) continue
      add((literal[1] ?? literal[2] ?? literal[3] ?? '').replace(/\$\{[^}]*\}/g, ' '))
    }
  }
  return names
}

describe('charts guard', () => {
  it('className 里只有 sc- 前缀的类名，没有 Tailwind 工具类', () => {
    expect(
      classNames(
        "<div className=\"flex sc-a\" /><b className={k === 'x' ? `sc-b-${n}` : cn({ a: 1 }, 'p-4')} />",
      ),
    ).toEqual(['flex', 'sc-a', 'sc-b-', 'p-4'])
    for (const [file, source] of sources) {
      const offending = classNames(source).filter((name) => !name.startsWith('sc-'))
      expect(
        offending,
        `${file} 中的非 sc- 类名（图表不依赖 Tailwind，样式写进 charts.css）`,
      ).toEqual([])
    }
  })

  it('只导入 react 与本目录的模块', () => {
    for (const [file, source] of sources) {
      const imports = [...source.matchAll(/(?:import|export)[^'"]*from\s+'([^']+)'/g)].map(
        (m) => m[1],
      )
      const outside = imports.filter(
        (spec) => spec !== 'react' && !/^\.\/[\w-]+\.tsx?$/.test(spec ?? ''),
      )
      expect(outside, `${file} 导入了目录外的模块（总控台按目录复制，不能依赖其他文件）`).toEqual(
        [],
      )
    }
  })

  it('不出现包作用域名（生成器会改名，指纹随之变化；总控台复制后也不认）', () => {
    for (const [file, source] of [...sources, ['charts.css', css] as const]) {
      expect(source, file).not.toContain('@saas/')
    }
  })

  it('charts.css 不写颜色字面量，类名都带 sc- 前缀', () => {
    const body = css.replace(/\/\*[\s\S]*?\*\//g, '')
    expect(body).not.toMatch(/#[\da-f]{3,8}\b|\b(?:rgba?|hsla?|oklch)\(/i)
    const selectors = [...body.matchAll(/\.([a-z][\w-]*)/gi)].map((m) => m[1])
    expect(selectors.filter((name) => !name?.startsWith('sc-'))).toEqual([])
  })

  it('过渡与动画只写在 prefers-reduced-motion: no-preference 里', () => {
    const body = css.replace(/\/\*[\s\S]*?\*\//g, '')
    const start = body.indexOf('@media (prefers-reduced-motion: no-preference)')
    expect(start).toBeGreaterThan(-1)
    const outside = body.slice(0, start)
    expect(outside).not.toMatch(/\b(?:transition|animation)\s*:/)
    // 该媒体查询是文件最后一块，之后没有别的规则
    expect(body.slice(start).match(/@media/g)).toHaveLength(1)
  })
})

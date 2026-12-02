// @vitest-environment node
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { withGeneratedBlock } from '../scripts/generate-type-scale.mjs'
import { typeScaleRoles, typeStyles, wideTypeStyles } from '../src/lib/type-scale.ts'
import { cn } from '../src/lib/utils.ts'

const globals = readFileSync(new URL('../src/styles/globals.css', import.meta.url), 'utf8')
const typeScaleSource = readFileSync(new URL('../src/lib/type-scale.ts', import.meta.url), 'utf8')

// 基线 :root（第一个 @layer base 中的 :root 块）与 hero 的宽屏媒体查询块
const rootBlock = globals.slice(globals.indexOf(':root {'), globals.indexOf('.dark {'))
const wideBlock = rootBlock.slice(rootBlock.indexOf('@media (min-width: 40rem)'))
const baseBlock = rootBlock.slice(0, rootBlock.indexOf('@media (min-width: 40rem)'))
const themeBlock = globals.slice(globals.indexOf('@theme inline {'))

function declared(block: string, name: string) {
  return block.match(new RegExp(`^\\s*--${name}:\\s*([^;]+);`, 'm'))?.[1]?.trim()
}

const NEW_ROLES = ['heading', 'heading-lg', 'hero'] as const

describe('字号阶梯（add-ui-scale-rules D1）', () => {
  it('包含设计稿 D1 的九个角色与取值', () => {
    expect([...typeScaleRoles].sort()).toEqual(
      [
        'body',
        'caption',
        'display',
        'heading',
        'heading-lg',
        'hero',
        'micro',
        'subtitle',
        'title',
      ].sort(),
    )
    expect(typeStyles.heading).toEqual({
      default: { size: 20, leading: 28 },
      compact: { size: 18, leading: 24 },
    })
    expect(typeStyles['heading-lg']).toEqual({
      default: { size: 24, leading: 32 },
      compact: { size: 20, leading: 26 },
    })
    expect(typeStyles.hero).toEqual({
      default: { size: 36, leading: 40 },
      compact: { size: 32, leading: 36 },
    })
    expect(wideTypeStyles.hero).toEqual({
      default: { size: 48, leading: 52 },
      compact: { size: 40, leading: 44 },
    })
  })

  it.each(typeScaleRoles)(
    '%s 在 default 与 compact 下都有与 typeStyles 一致的字号和行高',
    (role) => {
      for (const [variant, suffix] of [
        ['default', ''],
        ['compact', '-compact'],
      ] as const) {
        const { size, leading } = typeStyles[role][variant]
        expect(declared(baseBlock, `fs-${role}${suffix}`)).toBe(`${size}px`)
        expect(declared(baseBlock, `lh-${role}${suffix}`)).toBe(`${leading}px`)
      }
      expect(declared(themeBlock, `text-${role}`)).toBe(`var(--fs-${role})`)
      expect(declared(themeBlock, `text-${role}--line-height`)).toBe(`var(--lh-${role})`)
    },
  )

  it('hero 在视口 ≥ 40rem 时由媒体查询切换，其他角色不随视口变化', () => {
    for (const [role, steps] of Object.entries(wideTypeStyles)) {
      for (const [variant, suffix] of [
        ['default', ''],
        ['compact', '-compact'],
      ] as const) {
        const { size, leading } = steps[variant]
        expect(declared(wideBlock, `fs-${role}${suffix}`)).toBe(`${size}px`)
        expect(declared(wideBlock, `lh-${role}${suffix}`)).toBe(`${leading}px`)
      }
    }
    const switched = [...wideBlock.matchAll(/--(?:fs|lh)-([a-z-]+?)(?:-compact)?:/g)].map(
      (match) => match[1],
    )
    expect(new Set(switched)).toEqual(new Set(Object.keys(wideTypeStyles)))
  })

  it('typeClasses 是从 typeStyles 生成的最新结果', () => {
    expect(withGeneratedBlock(typeScaleSource, typeStyles)).toBe(typeScaleSource)
  })

  it.each(typeScaleRoles)('cn 合并 text-%s 与颜色类时两者都保留', (role) => {
    expect(cn(`text-${role}`, 'text-muted-foreground')).toBe(`text-${role} text-muted-foreground`)
  })

  it('新角色之间仍按字号互相覆盖', () => {
    for (const role of NEW_ROLES) {
      expect(cn('text-body', `text-${role}`)).toBe(`text-${role}`)
    }
    expect(cn('text-heading', 'text-heading-lg')).toBe('text-heading-lg')
  })
})

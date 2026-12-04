import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// 积分包有没有有效期由套餐配置（creditExpiryDays）决定，衍生项目可以改。「永不过期」这类说法只能出现在
// 按配置判断「没有有效期」之后显示的文案里，不能写死在总是显示的句子中（xuanxue 曾因此对用户说了不实的话）。
const root = fileURLToPath(new URL('../../../../../', import.meta.url))
const PERMANENCE =
  /never expire|don't expire|doesn't expire|do not expire|does not expire|永不过期|不会过期|长期有效|永久有效|不过期/i
/** 允许说「不过期」的文案键：只在有效期为空（null）的条件分支里使用 */
const ALLOWED = new Set([
  'billing_page_pack_permanent',
  'pricing_page_fact_pack_title',
  'pricing_page_packs_desc',
  'pricing_page_pack_permanent',
  'usage_page_no_expiry',
  'admin_never',
  'admin_confirm_row_never',
])

function messageFiles(): string[] {
  const dirs = [join(root, 'apps/web/messages')]
  for (const plugin of readdirSync(join(root, 'plugins')))
    dirs.push(join(root, 'plugins', plugin, 'messages'))
  return dirs.flatMap((dir) => {
    try {
      return readdirSync(dir).flatMap((locale) =>
        readdirSync(join(dir, locale))
          .filter((file) => file.endsWith('.json'))
          .map((file) => join(dir, locale, file)),
      )
    } catch {
      return []
    }
  })
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : sourceFiles(path)
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : []
  })
}

describe('「不过期」说法与有效期配置一致', () => {
  it('只有登记过的文案键说「不过期」', () => {
    const offenders = messageFiles().flatMap((file) =>
      Object.entries(JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>)
        .filter(
          ([key, value]) =>
            typeof value === 'string' && PERMANENCE.test(value) && !ALLOWED.has(key),
        )
        .map(([key]) => `${file.slice(root.length)} → ${key}`),
    )
    expect(
      offenders,
      '这些文案写了「不过期」但没有按有效期配置判断：积分包有效期由套餐 creditExpiryDays 决定，' +
        '改成不提有效期的说法，或拆成两条文案并按 creditExpiryDays === null 分支显示后，把键加入 ALLOWED',
    ).toEqual([])
  })

  it('登记过的键只在有效期为空的分支里使用', () => {
    const files = [join(root, 'apps/web/src'), join(root, 'plugins')].flatMap(sourceFiles)
    const offenders: string[] = []
    for (const file of files) {
      const lines = readFileSync(file, 'utf8').split('\n')
      lines.forEach((line, index) => {
        for (const key of ALLOWED) {
          if (!line.includes(`m.${key}(`)) continue
          const context = lines.slice(Math.max(0, index - 3), index + 1).join('\n')
          if (!/null|expiresAt\)?\s*\?\??|ExpiryDays\s*\?/.test(context))
            offenders.push(`${file.slice(root.length)}:${index + 1} → ${key}`)
        }
      })
    }
    expect(
      offenders,
      '「不过期」文案只能在有效期为空时显示：在调用处按 creditExpiryDays / expiresAt === null 判断后再用',
    ).toEqual([])
  })
})

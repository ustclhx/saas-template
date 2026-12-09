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
/** 顾客能看到的「不过期」文案键：只在 expiry-copy.ts 按有效期为空取用 */
const CUSTOMER_KEYS = [
  'billing_page_pack_permanent',
  'pricing_page_fact_pack_title',
  'pricing_page_fact_pack_desc',
  'pricing_page_packs_desc',
  'pricing_page_pack_permanent',
  'usage_page_no_expiry',
]
/** 后台表格里到期时间为空时显示的「不过期」（只给管理员看，按 expiresAt 为空显示） */
const ALLOWED = new Set([...CUSTOMER_KEYS, 'admin_never', 'admin_confirm_row_never'])

function messageFiles(): string[] {
  // 站点文案与后台单独的中英文文案（messages-admin）
  const dirs: string[] = []
  for (const kind of ['messages', 'messages-admin']) {
    dirs.push(join(root, 'apps/web', kind))
    for (const plugin of readdirSync(join(root, 'plugins')))
      dirs.push(join(root, 'plugins', plugin, kind))
  }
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
        '改成不提有效期的说法，或拆成两条文案、在 features/billing/expiry-copy.ts 按有效期为空取用后，把键加入 CUSTOMER_KEYS',
    ).toEqual([])
  })

  it('顾客看到的「不过期」文案只在 expiry-copy.ts 里按有效期取用', () => {
    // 页面调用处不能自己判断有效期：判断写反（如 === null 写成 !== null）会对有期限的积分包说「不过期」
    const files = [join(root, 'apps/web/src'), join(root, 'plugins')].flatMap(sourceFiles)
    const offenders: string[] = []
    for (const file of files) {
      if (file.endsWith('/features/billing/expiry-copy.ts')) continue
      const text = readFileSync(file, 'utf8')
      for (const key of CUSTOMER_KEYS)
        if (text.includes(`m.${key}(`)) offenders.push(`${file.slice(root.length)} → ${key}`)
    }
    expect(
      offenders,
      '「不过期」文案只能经 features/billing/expiry-copy.ts 的函数取用（按有效期为空判断），页面里改调这些函数',
    ).toEqual([])
  })
})

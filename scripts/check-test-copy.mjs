#!/usr/bin/env node
// 测试里不许写死界面文字：端到端（apps/web/e2e、plugins/*/e2e）与单元测试（*.test.ts / *.test.tsx）中的
// 字符串字面量、模板字符串的固定开头、正则字面量的固定前缀，若与 messages/en 或 messages/zh 里任一文案值完全相同，
// 或长度 ≥ 12 且是某条文案的开头，就报错。改文案时这些断言不会跟着变，只能等夜间检查发现。
// 改法：单元测试用 m.<键>()，端到端用 e2e/fixtures.ts 的 message('<键>')（读文案文件）。
//
// 存量记在 check-test-copy.baseline.json（文件 → 写死的原文 → 次数；按原文记，生成项目去掉插件或语言后
// 同一句可能对应到别的文案键，原文不变），只许减少：
//   node scripts/check-test-copy.mjs --shrink-baseline   把基线收到当前存量（不会放大）
//   node scripts/check-test-copy.mjs --freeze-baseline   按当前存量重写基线：只在首次采用本检查时用一次（衍生项目同步后），
//                                                         之后放宽基线须经负责人同意，基线文件的改动在合并请求里可见
// 与文案碰巧相同的测试数据登记在 check-test-copy.allow.json（文件、原文、原因）。
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isMain } from './lib/is-main.mjs'

export const PREFIX_MIN = 12
const BASELINE = 'scripts/check-test-copy.baseline.json'
const ALLOW = 'scripts/check-test-copy.allow.json'
const LOCALES = ['en', 'zh']

/** 读全部文案：值 → 键（同值多键时取第一个，报错只需指向其中一个） */
export function readMessages(root) {
  const dirs = []
  for (const locale of LOCALES) {
    dirs.push(join(root, 'apps/web/messages', locale))
    for (const plugin of safeReaddir(join(root, 'plugins')))
      dirs.push(join(root, 'plugins', plugin, 'messages', locale))
  }
  const values = new Map()
  for (const dir of dirs)
    for (const file of safeReaddir(dir)
      .filter((name) => name.endsWith('.json'))
      .sort()) {
      const data = JSON.parse(readFileSync(join(dir, file), 'utf8'))
      for (const [key, value] of Object.entries(data))
        if (typeof value === 'string' && !values.has(value)) values.set(value, key)
    }
  return values
}

function safeReaddir(dir) {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

export function isTestFile(path) {
  return (
    /^(apps\/web|plugins\/[^/]+)\/e2e\/.+\.[cm]?[jt]sx?$/.test(path) || /\.test\.tsx?$/.test(path)
  )
}

/** 一行里的候选文字：引号字符串、模板字符串的固定开头、正则字面量 ^ 之后的固定前缀 */
export function literalsInLine(line) {
  const trimmed = line.trim()
  if (/^(\/\/|\*|\/\*|import\b|export\s.*\bfrom\b)/.test(trimmed)) return []
  const out = []
  for (const match of line.matchAll(
    /'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"|`((?:[^`\\\n]|\\.)*)`/g,
  )) {
    const raw = match[1] ?? match[2] ?? match[3] ?? ''
    const text = match[3] !== undefined ? raw.split('${')[0] : raw
    const exact = match[3] === undefined || !raw.includes('${')
    out.push({ text: text.replace(/\\(.)/g, '$1'), exact })
  }
  for (const match of line.matchAll(/(?:^|[(,=:!&|?\s])\/\^((?:[^/\\\n]|\\.)+)\/[dgimsuy]*/g)) {
    const prefix = /^[^\\[\]().*+?{}|$^]*/.exec(match[1] ?? '')?.[0] ?? ''
    out.push({ text: prefix, exact: false })
  }
  return out
}

/** 候选文字是否写死了某条文案：完全相同，或（≥ PREFIX_MIN 字符）是文案开头 */
export function matchMessage(candidate, messages) {
  const text = candidate.text
  if (!/[\p{L}]/u.test(text) || text.trim().length < 2) return undefined
  // 全小写、无空格的英文像标识符或数据取值（如 'image'、'unavailable'），不当界面文字
  if (/^[a-z][a-z0-9_.:/-]*$/.test(text)) return undefined
  if (candidate.exact && messages.has(text)) return messages.get(text)
  if (text.length >= PREFIX_MIN)
    for (const [value, key] of messages) if (value !== text && value.startsWith(text)) return key
  if (!candidate.exact && messages.has(text)) return messages.get(text)
  return undefined
}

export function scan(root, files, messages, allow) {
  const allowed = new Set(allow.map((entry) => `${entry.file}\u0000${entry.text}`))
  const hits = []
  for (const file of files) {
    const lines = readFileSync(join(root, file), 'utf8').split('\n')
    lines.forEach((line, index) => {
      for (const candidate of literalsInLine(line)) {
        const key = matchMessage(candidate, messages)
        if (!key || allowed.has(`${file}\u0000${candidate.text}`)) continue
        hits.push({ file, line: index + 1, text: candidate.text, key })
      }
    })
  }
  return hits
}

export function countByText(hits) {
  const files = {}
  for (const hit of hits) {
    files[hit.file] ??= {}
    files[hit.file][hit.text] = (files[hit.file][hit.text] ?? 0) + 1
  }
  return sortObject(Object.fromEntries(Object.entries(files).map(([f, k]) => [f, sortObject(k)])))
}

function sortObject(object) {
  return Object.fromEntries(Object.entries(object).sort(([a], [b]) => a.localeCompare(b)))
}

/** 超出基线的命中（新文件、新键或次数增加）才报错；基线里多出来的（已修掉）只提示收紧 */
export function compare(hits, baseline) {
  const counts = countByText(hits)
  const over = []
  const stale = []
  for (const [file, keys] of Object.entries(counts))
    for (const [text, count] of Object.entries(keys)) {
      const frozen = baseline[file]?.[text] ?? 0
      if (count > frozen)
        over.push(
          ...hits
            .filter((h) => h.file === file && h.text === text)
            .map((h) => ({ ...h, frozen, count })),
        )
    }
  for (const [file, keys] of Object.entries(baseline))
    for (const [text, frozen] of Object.entries(keys))
      if ((counts[file]?.[text] ?? 0) < frozen) stale.push({ file, text })
  return { over, stale, counts }
}

function listFiles(root) {
  return execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' })
    .split('\0')
    .filter(Boolean)
    .filter(isTestFile)
}

function readJson(root, path, fallback) {
  try {
    return JSON.parse(readFileSync(join(root, path), 'utf8'))
  } catch {
    return fallback
  }
}

/** 与基准分支的基线相比变大的条目（新文件、新原文或次数增加）；合并前检查用它拦住放大基线 */
export function grownEntries(current, base) {
  const grown = []
  for (const [file, texts] of Object.entries(current))
    for (const [text, count] of Object.entries(texts)) {
      const before = base[file]?.[text] ?? 0
      if (count > before) grown.push({ file, text, before, count })
    }
  return grown
}

/** 读基准提交上的基线；基准上还没有这个文件（首次采用本检查）时返回 undefined */
export function baselineAt(root, ref) {
  try {
    const text = execFileSync('git', ['show', `${ref}:${BASELINE}`], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    return JSON.parse(text).files ?? {}
  } catch {
    return undefined
  }
}

export function run(root, { shrink = false, freeze = false } = {}) {
  const messages = readMessages(root)
  const allow = readJson(root, ALLOW, { entries: [] }).entries ?? []
  for (const entry of allow)
    if (!entry.reason) throw new Error(`${ALLOW}：${entry.file} 的「${entry.text}」缺少 reason`)
  const baselineFile = readJson(root, BASELINE, { description: '', files: {} })
  const hits = scan(root, listFiles(root), messages, allow)
  const { over, stale, counts } = compare(hits, baselineFile.files ?? {})
  if (freeze) {
    writeFileSync(
      join(root, BASELINE),
      `${JSON.stringify({ ...baselineFile, files: counts }, null, 2)}\n`,
    )
    return { over: [], stale: [], total: hits.length }
  }
  if (shrink) {
    const files = {}
    for (const [file, keys] of Object.entries(baselineFile.files ?? {}))
      for (const [key, frozen] of Object.entries(keys)) {
        const now = Math.min(frozen, counts[file]?.[key] ?? 0)
        if (now <= 0) continue
        files[file] ??= {}
        files[file][key] = now
      }
    writeFileSync(
      join(root, BASELINE),
      `${JSON.stringify({ ...baselineFile, files: sortObject(files) }, null, 2)}\n`,
    )
  }
  return { over, stale: shrink ? [] : stale, total: hits.length }
}

if (isMain(import.meta.url)) {
  const root = process.cwd()
  const baseIndex = process.argv.indexOf('--base')
  if (baseIndex > 0) {
    // 合并前检查：基线只许减少，对照基准提交上的基线，任何一项变大都失败（含 --freeze-baseline 与手改）
    const ref = process.argv[baseIndex + 1] ?? ''
    const base = baselineAt(root, ref)
    if (!base) {
      console.log(`基准 ${ref} 上还没有 ${BASELINE}，首次采用，跳过基线对照`)
      process.exit(0)
    }
    const grown = grownEntries(readJson(root, BASELINE, { files: {} }).files ?? {}, base)
    for (const entry of grown)
      console.error(
        `${BASELINE}：${entry.file} 的「${entry.text}」由 ${entry.before} 处增加到 ${entry.count} 处。基线只许减少：把新写死的文字改用文案键；确需放宽须经负责人同意。`,
      )
    if (grown.length) process.exit(1)
    console.log(`测试写死界面文字基线未变大（对照 ${ref}）`)
    process.exit(0)
  }
  const { over, stale, total } = run(root, {
    shrink: process.argv.includes('--shrink-baseline'),
    freeze: process.argv.includes('--freeze-baseline'),
  })
  for (const hit of over)
    console.error(
      `${hit.file}:${hit.line}：写死了界面文字「${hit.text}」（文案键 ${hit.key}${hit.frozen ? `；本文件这句存量 ${hit.frozen} 处、现有 ${hit.count} 处，新增的在列出的行里` : ''}）。改用 m.${hit.key}()（单元测试）或 message('${hit.key}')（端到端，读文案文件）；确是测试数据就登记到 ${ALLOW} 并写明原因。`,
    )
  // 已修掉的存量只提示不失败：生成项目时去掉的插件文件也会让基线多出条目
  if (stale.length)
    console.log(
      `基线里有 ${stale.length} 项已经修掉，可运行 node scripts/check-test-copy.mjs --shrink-baseline 收紧基线（只会减少）。`,
    )
  if (over.length) process.exit(1)
  console.log(`测试写死界面文字检查通过：存量 ${total} 处（基线只许减少）`)
}

#!/usr/bin/env node
// 测试里不许写死界面文字：端到端（apps/web/e2e、plugins/*/e2e）与单元测试（*.test.ts / *.test.tsx）中的
// 字符串字面量、模板字符串的固定开头、正则字面量的固定前缀，若与 messages/、messages-admin/ 的 en 或 zh 里任一文案值完全相同，
// 或长度 ≥ 12 且是某条文案的开头，就报错。改文案时这些断言不会跟着变，只能等夜间检查发现。
// 改法：单元测试用 m.<键>()，端到端用 e2e/fixtures.ts 的 message('<键>')（站点）或 adminMessage('<键>')（后台）。
//
// 存量记在 check-test-copy.baseline.json（文件 → 写死的原文 → 次数；按原文记，生成项目去掉插件或语言后
// 同一句可能对应到别的文案键，原文不变），只许减少：
//   node scripts/check-test-copy.mjs --shrink-baseline   把基线收到当前存量（不会放大）
//   node scripts/check-test-copy.mjs --freeze-baseline   首次采用（还没有基线文件）时按当前存量写基线；已有基线时拒绝
//   node scripts/check-test-copy.mjs --base <提交>        合并前对照目标提交：目标已有基线时逐项不得变大；
//                                                         目标还没有基线时，不得超过在目标提交上实际扫描的结果；
//                                                         例外清单相比目标新增的条目，须逐条写进合并请求说明（PR_BODY）
// 与文案碰巧相同的测试数据登记在 check-test-copy.allow.json（文件、原文、原因）。
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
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
    // 站点文案与后台文案（messages-admin，后台单独的中英文工程）
    for (const kind of ['messages', 'messages-admin']) {
      dirs.push(join(root, 'apps/web', kind, locale))
      for (const plugin of safeReaddir(join(root, 'plugins')))
        dirs.push(join(root, 'plugins', plugin, kind, locale))
    }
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

/** 去掉行尾注释：跳过字符串内的 //，其余位置的 // 之后都是注释 */
export function stripLineComment(line) {
  let quote = ''
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (quote) {
      if (ch === '\\') i++
      else if (ch === quote) quote = ''
    } else if (ch === "'" || ch === '"' || ch === '`') quote = ch
    else if (ch === '/' && line[i + 1] === '/') return line.slice(0, i)
  }
  return line
}

/** 模块名与路径（import、vi.mock、typeof import 的参数）不是界面文字 */
const MODULE_SPECIFIER = /^(?:@[\w.-]+\/[\w./-]*|\.{1,2}\/\S*|node:\S+|[\w.-]+\/[\w./-]+)$/

/** 一行里的候选文字：引号字符串、模板字符串的固定开头、正则字面量 ^ 之后的固定前缀（/^…$/ 全是固定文字时按整句） */
/**
 * 正则 ^ 之后的固定文字：转义的标点（\. \" \(）还原成字面字符，遇到元字符或 \d 这类字符类就停。
 * whole：固定文字之后正好只剩结尾的 $，即整个正则等于整句比较。
 */
export function regexLiteralText(body) {
  let text = ''
  let i = 0
  while (i < body.length) {
    const ch = body[i]
    if (ch === '\\') {
      const next = body[i + 1] ?? ''
      if (!next || /[A-Za-z0-9]/.test(next)) break
      text += next
      i += 2
      continue
    }
    if ('[](){}*+?|.^$'.includes(ch)) break
    text += ch
    i++
  }
  return { text, whole: body.slice(i) === '$' }
}

const ANCHORED_REGEX = /(?:^|[(,=:!&|?\s])\/\^((?:[^/\\\n]|\\.)+)\/[dgimsuy]*/g

export function literalsInLine(raw) {
  const trimmed = raw.trim()
  if (/^(\/\/|\*|\/\*|import\b|export\s.*\bfrom\b)/.test(trimmed)) return []
  const line = stripLineComment(raw)
  const out = []
  // 先取正则字面量，再把它们从行里抹掉：正则里的引号（/^This note says "Cancel"$/）不当字符串截取
  let masked = line
  for (const match of line.matchAll(ANCHORED_REGEX)) {
    const { text, whole } = regexLiteralText(match[1] ?? '')
    // /^张$/ 这类首尾都锚定、中间全是固定文字的正则等于整句比较，按完整文案比
    out.push({ text, exact: whole, whole })
    const at = match.index ?? 0
    masked = `${masked.slice(0, at)}${' '.repeat(match[0].length)}${masked.slice(at + match[0].length)}`
  }
  for (const match of masked.matchAll(
    /'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"|`((?:[^`\\\n]|\\.)*)`/g,
  )) {
    const body = match[1] ?? match[2] ?? match[3] ?? ''
    const text = (match[3] !== undefined ? body.split('${')[0] : body).replace(/\\(.)/g, '$1')
    if (MODULE_SPECIFIER.test(text)) continue
    out.push({ text, exact: match[3] === undefined || !body.includes('${') })
  }
  return out
}

const CJK = /[㐀-鿿]/

/** 候选文字是否写死了某条文案：完全相同，或（≥ PREFIX_MIN 字符）是文案开头 */
export function matchMessage(candidate, messages) {
  const text = candidate.text
  if (!/[\p{L}]/u.test(text)) return undefined
  // 单字只认中文整条文案（如「张」）；英文单字母不算
  if (text.trim().length < 2 && !(candidate.exact && CJK.test(text))) return undefined
  // 全小写、无空格的英文像标识符或数据取值（如 'image'、'unavailable'），不当界面文字
  if (/^[a-z][a-z0-9_.:/-]*$/.test(text)) return undefined
  if (messages.has(text)) return messages.get(text)
  // 首尾锚定的完整正则（如 /^Internal note$/）只匹配整句：整句对不上就不算，不再退回按开头比
  if (candidate.whole) return undefined
  if (text.length >= PREFIX_MIN)
    for (const [value, key] of messages) if (value.startsWith(text)) return key
  return undefined
}

function messageValue(messages, key) {
  for (const [value, k] of messages) if (k === key) return value
  return ''
}

export function scanText(file, content, messages, allowed = new Set()) {
  const hits = []
  content.split('\n').forEach((line, index) => {
    for (const candidate of literalsInLine(line)) {
      const key = matchMessage(candidate, messages)
      if (!key || allowed.has(`${file}\u0000${candidate.text}`)) continue
      const params = /\{[^}]+\}/.test(messageValue(messages, key))
      hits.push({ file, line: index + 1, text: candidate.text, key, params })
    }
  })
  return hits
}

export function scan(root, files, messages, allow) {
  const allowed = new Set(allow.map((entry) => `${entry.file}\u0000${entry.text}`))
  return files.flatMap((file) =>
    scanText(file, readFileSync(join(root, file), 'utf8'), messages, allowed),
  )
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

/** 超出基线的命中（新文件、新原文或次数增加）才报错；基线里多出来的（已修掉）只提示收紧 */
export function compare(hits, baseline) {
  const counts = countByText(hits)
  const over = []
  const stale = []
  for (const [file, texts] of Object.entries(counts))
    for (const [text, count] of Object.entries(texts)) {
      const frozen = baseline[file]?.[text] ?? 0
      if (count > frozen)
        over.push(
          ...hits
            .filter((h) => h.file === file && h.text === text)
            .map((h) => ({ ...h, frozen, count })),
        )
    }
  for (const [file, texts] of Object.entries(baseline))
    for (const [text, frozen] of Object.entries(texts))
      if ((counts[file]?.[text] ?? 0) < frozen) stale.push({ file, text })
  return { over, stale, counts }
}

/** 与上限相比变大的条目（新文件、新原文或次数增加） */
export function grownEntries(current, limit) {
  const grown = []
  for (const [file, texts] of Object.entries(current))
    for (const [text, count] of Object.entries(texts)) {
      const before = limit[file]?.[text] ?? 0
      if (count > before) grown.push({ file, text, before, count })
    }
  return grown
}

/** 例外清单相比目标新增、且没写进合并请求说明的条目（说明里须同时出现文件路径与原文） */
export function unlistedNewExemptions(current, base, prBody) {
  const known = new Set(base.map((entry) => `${entry.file}\u0000${entry.text}`))
  return current.filter(
    (entry) =>
      !known.has(`${entry.file}\u0000${entry.text}`) &&
      !(prBody.includes(entry.file) && prBody.includes(entry.text)),
  )
}

function git(root, args) {
  return execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 256 * 1024 * 1024,
  })
}

function listFiles(root) {
  return git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'])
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

function showJson(root, ref, path) {
  try {
    return JSON.parse(git(root, ['show', `${ref}:${path}`]))
  } catch {
    return undefined
  }
}

/** 在目标提交的文件树上实际扫描（目标还没有基线时，首次基线不得超过它） */
export function scanAt(root, ref) {
  const dir = mkdtempSync(join(tmpdir(), 'check-test-copy-'))
  try {
    const archive = execFileSync('git', ['archive', '--format=tar', ref], {
      cwd: root,
      maxBuffer: 1024 * 1024 * 1024,
    })
    execFileSync('tar', ['-x', '-C', dir], { input: archive })
    const files = git(root, ['ls-tree', '-r', '-z', '--name-only', ref])
      .split('\0')
      .filter(Boolean)
      .filter(isTestFile)
    return countByText(scan(dir, files, readMessages(dir), []))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** 合并前对照目标提交；读不到目标提交直接报错，不当作首次采用 */
/** requireDescription=false 用于推送到主分支：新增例外已在合并请求的检查里核对过说明，推送事件没有说明可读 */
export function checkAgainstBase(root, ref, prBody = '', { requireDescription = true } = {}) {
  try {
    git(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])
  } catch {
    return { error: `读不到目标提交 ${ref}：请确认 checkout 拉取了完整历史（fetch-depth: 0）` }
  }
  const current = readJson(root, BASELINE, { files: {} }).files ?? {}
  const baseFile = showJson(root, ref, BASELINE)
  const limit = baseFile ? (baseFile.files ?? {}) : scanAt(root, ref)
  const grown = grownEntries(current, limit)
  const currentAllow = readJson(root, ALLOW, { entries: [] }).entries ?? []
  const baseAllow = showJson(root, ref, ALLOW)?.entries ?? []
  const exemptions = requireDescription
    ? unlistedNewExemptions(currentAllow, baseAllow, prBody)
    : []
  return { grown, exemptions, firstAdoption: !baseFile }
}

export function run(root, { shrink = false, freeze = false } = {}) {
  const messages = readMessages(root)
  const allow = readJson(root, ALLOW, { entries: [] }).entries ?? []
  for (const entry of allow)
    if (!entry.reason) throw new Error(`${ALLOW}：${entry.file} 的「${entry.text}」缺少 reason`)
  const baselineFile = readJson(root, BASELINE, undefined)
  const hits = scan(root, listFiles(root), messages, allow)
  const { over, stale, counts } = compare(hits, baselineFile?.files ?? {})
  if (freeze) {
    if (baselineFile)
      throw new Error(
        `${BASELINE} 已存在：冻结只在首次采用时用一次。新写死的文字请改用文案键，修掉的用 --shrink-baseline 收紧`,
      )
    const description =
      '测试写死界面文字的存量（文件 → 写死的原文 → 次数）；只许减少：修掉后运行 node scripts/check-test-copy.mjs --shrink-baseline。新代码一处也不许有。'
    writeFileSync(
      join(root, BASELINE),
      `${JSON.stringify({ description, files: counts }, null, 2)}\n`,
    )
    return { over: [], stale: [], total: hits.length }
  }
  if (shrink && baselineFile) {
    const files = {}
    for (const [file, texts] of Object.entries(baselineFile.files ?? {}))
      for (const [text, frozen] of Object.entries(texts)) {
        const now = Math.min(frozen, counts[file]?.[text] ?? 0)
        if (now <= 0) continue
        files[file] ??= {}
        files[file][text] = now
      }
    writeFileSync(
      join(root, BASELINE),
      `${JSON.stringify({ ...baselineFile, files: sortObject(files) }, null, 2)}\n`,
    )
  }
  return { over, stale: shrink ? [] : stale, total: hits.length }
}

function fixHint(hit) {
  return hit.params
    ? `改用 m.${hit.key}({ …参数 })（单元测试）或 message('${hit.key}') 并替换其中的 {参数}（端到端，读文案文件；后台文字用 adminMessage）`
    : `改用 m.${hit.key}()（单元测试）或 message('${hit.key}')（端到端，读文案文件；后台文字用 adminMessage）`
}

if (isMain(import.meta.url)) {
  const root = process.cwd()
  const baseIndex = process.argv.indexOf('--base')
  if (baseIndex > 0) {
    const ref = process.argv[baseIndex + 1] ?? ''
    const result = checkAgainstBase(root, ref, process.env.PR_BODY ?? '', {
      requireDescription: process.env.CHECK_PR_DESCRIPTION !== 'false',
    })
    if (result.error) {
      console.error(result.error)
      process.exit(1)
    }
    const source = result.firstAdoption ? `在 ${ref} 上实际扫描的结果` : `${ref} 上的基线`
    for (const entry of result.grown)
      console.error(
        `${BASELINE}：${entry.file} 的「${entry.text}」${entry.count} 处，超过${source}（${entry.before} 处）。基线只许减少，本次新写死的文字请改用文案键。`,
      )
    for (const entry of result.exemptions)
      console.error(
        `${ALLOW}：新增例外 ${entry.file} 的「${entry.text}」没有写进合并请求说明。例外只许减少；确是测试数据，在说明里单独列出文件路径与原文。`,
      )
    if (result.grown.length || result.exemptions.length) process.exit(1)
    console.log(`测试写死界面文字基线未超过 ${source}`)
    process.exit(0)
  }
  let result
  try {
    result = run(root, {
      shrink: process.argv.includes('--shrink-baseline'),
      freeze: process.argv.includes('--freeze-baseline'),
    })
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
  const { over, stale, total } = result
  for (const hit of over)
    console.error(
      `${hit.file}:${hit.line}：写死了界面文字「${hit.text}」（文案键 ${hit.key}${hit.frozen ? `；本文件这句存量 ${hit.frozen} 处、现有 ${hit.count} 处，新增的在列出的行里` : ''}）。${fixHint(hit)}；确是测试数据就登记到 ${ALLOW} 并写明原因。`,
    )
  // 已修掉的存量只提示不失败：生成项目时去掉的插件文件也会让基线多出条目
  if (stale.length)
    console.log(
      `基线里有 ${stale.length} 项已经修掉，可运行 node scripts/check-test-copy.mjs --shrink-baseline 收紧基线（只会减少）。`,
    )
  if (over.length) process.exit(1)
  console.log(`测试写死界面文字检查通过：存量 ${total} 处（基线只许减少）`)
}

#!/usr/bin/env node
// 合并请求改了界面文字时，说明里的「## 界面文字 Neon 复审」一栏必须把三项都填上实际内容。
// 由 .github/workflows/pr-description.yml 调用：
//   PR_BODY=<说明> node scripts/ci/check-ui-copy-review.mjs --base origin/main
// 「改了界面文字」的判断：
// - 纯文案文件（翻译、内容、梗配置、邮件模板）按路径算；
// - template.config.ts 只看展示字段（站点名、营销文字等）的字符串值；
// - .tsx 提取改动前后的文案值（JSX 文字、可读属性、m.*() 文案键、含中文或多个词的字符串），
//   同一文件里删去的和新增的文案词完全相同（只改逻辑、只换行或挪位置）就不算。
import { execFileSync } from 'node:child_process'
import { parseArgs } from 'node:util'
import { isMain } from '../lib/is-main.mjs'

export const SECTION_TITLE = '界面文字 Neon 复审'
export const FIELDS = [
  { key: 'changes', label: '文案改动', pattern: /文案改动/ },
  { key: 'neon', label: 'Neon 原始意见', pattern: /Neon\s*原始意见(?:位置)?/i },
  { key: 'decisions', label: '采纳和未采纳', pattern: /采纳和未采纳(?:的理由)?/ },
]

// 本仓库相关的路径与写法都在这里；复制到其他仓库时只改这一处。
export const REPO_CONFIG = {
  // 整个文件都是界面文字的路径
  copyFiles: [
    /^apps\/web\/messages(?:-admin)?\//,
    /^apps\/web\/content\//,
    /^plugins\/[^/]+\/messages(?:-admin)?\//,
    /^packages\/email\/src\/messages\.ts$/,
    /^packages\/email\/src\/[^/]+\.tsx$/,
    // 后台任务发到运营通知渠道（Telegram、Discord、Webhook）的正文
    /^apps\/jobs\/src\/notifications\/operations-copy\.ts$/,
  ],
  // 只看展示字段字符串值的配置文件（仓库相对路径）
  configFiles: ['template.config.ts'],
  // 配置文件里算作展示文字的字段名
  configCopyKeys:
    /^(?:name|title|description|label|source|value|tagline|headline|heading|subtitle|subheading|cta|text|question|answer|quote|author|role|en|zh)$/,
  // 需要比较改动前后文案值的 .tsx 所在目录
  tsxScopes: [/^apps\/web\/src\//, /^plugins\/[^/]+\/src\//, /^packages\/ui\/src\//],
  // 不算界面文字的测试与 e2e 文件
  testFiles: /(?:\.test\.|\.spec\.)[cm]?[jt]sx?$|(?:^|\/)(?:e2e|e2e-live|__tests__|test|tests)\//,
  // 直接渲染的文案键调用（paraglide 的 m.key()），换键即算改文字
  messageCall: /\bm\.([A-Za-z_$][\w$]*)\s*\(/g,
}

// 交给比较文案值的文件（git diff 的 pathspec）
export const DIFF_PATHSPECS = ['*.tsx', ...REPO_CONFIG.configFiles]

export function isCopyFile(path) {
  return !REPO_CONFIG.testFiles.test(path) && REPO_CONFIG.copyFiles.some((re) => re.test(path))
}

export function isTsxCandidate(path) {
  return (
    path.endsWith('.tsx') &&
    !REPO_CONFIG.testFiles.test(path) &&
    REPO_CONFIG.tsxScopes.some((re) => re.test(path))
  )
}

// ---------- 从一行代码里提取文案值 ----------

const STRING_LITERAL = /'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\\n]|\\.)*`/g
const CJK = /[㐀-鿿豈-﫿぀-ヿ가-힯]/
const TWO_WORDS = /\p{L}+[\s ]+\p{L}+/u
// 明确承载文案的属性：单词、无空格中文、中点分隔都算
const READABLE_ATTR =
  /\b(aria-label|aria-description|aria-placeholder|aria-roledescription|placeholder|title|alt|label)\s*=\s*(?:"([^"]*)"|'([^']*)'|\{\s*(?:"([^"]*)"|'([^']*)'|`([^`$]*)`)\s*\})/g
// 样式类名与 rel 的值不是文案
const CLASS_ATTR =
  /\b(?:className|class|rel)\s*=\s*(?:"[^"]*"|'[^']*'|\{\s*(?:"[^"]*"|'[^']*'|`[^`]*`)\s*\})/g
const CLASS_TOKEN = /^[a-z0-9!@:\-[\]/().%#_,=&>*~+'"]+$/
// 这些位置的字符串是给开发者看的或是类名
const DEV_PREFIX =
  /(?:new\s+\w*Error|console\.\w+|\b(?:cn|clsx|cva|twMerge|classNames))\s*\([^()]*$|\b(?:className|class|rel)\s*:\s*$/
const CODE_KEYWORD =
  /^(?:import|export|return|const|let|var|type|interface|enum|namespace|module|declare|from|await|case|default|switch|else|if|for|while|do|try|catch|finally|function|async|yield|throw|new|break|continue|delete|void|typeof|keyof|readonly|extends|implements|satisfies|as|in|of|static|public|private|protected|abstract|get|set|null|undefined|true|false)\b/

function isClassList(value) {
  const tokens = value.trim().split(/\s+/)
  return (
    tokens.every((token) => CLASS_TOKEN.test(token)) &&
    tokens.some((token) => /[-:[/\d]/.test(token))
  )
}

function isCopyString(value) {
  const text = value.replace(/\$\{[^}]*\}/g, ' ')
  if (/^(?:https?:|mailto:|\/|#|\.{0,2}\/)|^use \w+$/.test(text.trim())) return false
  return CJK.test(text) || (TWO_WORDS.test(text) && !isClassList(text))
}

/** 标签之间的一段文字是否像正文（不是代码）；continuation 为上一行正文的续行，允许单个小写词 */
function isProse(piece, continuation = false) {
  if (!/\p{L}/u.test(piece)) return false
  if (
    /[=()[\]{}<>`]|^[|&?:.,;]|^\w+\??\s*:|\w\.\w+|""|^\w+\s+as\s+\w+,?$|^!|&&|\|\||\s\?(?:\s|$)/.test(
      piece,
    )
  )
    return false
  if (CODE_KEYWORD.test(piece)) return false
  // 单个词：只认中文或首字母大写且不带逗号的（避开多行解构、导入里的标识符）
  if (!/\s/.test(piece.trim()))
    return (
      CJK.test(piece) ||
      /^[A-Z][\p{L}\p{N}!?.…]*$/u.test(piece.trim()) ||
      (continuation && /^[\p{L}][\p{L}\p{N}'’!?.,…-]*$/u.test(piece.trim()))
    )
  return true
}

/** 去掉一行里的注释；返回 [剩余文本, 是否仍在跨行注释里] */
function stripComments(line, inComment) {
  let text = line
  if (inComment) {
    const end = text.indexOf('*/')
    if (end === -1) return ['', true]
    text = text.slice(end + 2)
  }
  text = text.replace(/\{\s*\/\*[\s\S]*?\*\/\s*\}/g, ' ').replace(/\/\*[\s\S]*?\*\//g, ' ')
  const open = text.indexOf('/*')
  if (open !== -1) return [text.slice(0, open), true]
  return [text.replace(/(^|\s)\/\/.*$/, '$1'), false]
}

/** 从 .tsx 的一行（已去注释）提取文案值 */
export function copyValuesInTsxLine(line, continuation = false) {
  const values = []
  let rest = line
  rest = rest.replace(READABLE_ATTR, (_, _name, ...groups) => {
    const value = groups.slice(0, 5).find((g) => g !== undefined) ?? ''
    if (/\p{L}/u.test(value)) values.push(value)
    return ' '
  })
  rest = rest.replace(CLASS_ATTR, ' ')
  for (const match of rest.matchAll(REPO_CONFIG.messageCall)) values.push(`${match[0].trim()})`)
  // 普通字符串：含中文或多个词，排除类名、链接与开发者报错
  rest = rest.replace(STRING_LITERAL, (literal, offset, whole) => {
    const value = literal.slice(1, -1)
    if (!DEV_PREFIX.test(whole.slice(0, offset)) && isCopyString(value)) values.push(value)
    return ' "" '
  })
  // JSX 文字：去掉 {表达式} 和完整的标签后剩下的正文片段；先把箭头和比较符换掉，免得被当成标签结尾
  rest = rest.replace(/=>/g, '=').replace(/\s[<>]=?\s/g, ' = ')
  for (let prev = ''; prev !== rest; ) {
    prev = rest
    rest = rest.replace(/\{[^{}<>]*\}/g, ' ')
  }
  const pieces = rest
    .replace(/<\/?[A-Za-z][^<>]*\/?>/g, '\u0000')
    .replace(/<>|<\/>/g, '\u0000')
    .split('\u0000')
  pieces.forEach((raw, index) => {
    const piece = raw.replace(/\s+/g, ' ').trim()
    // 没有标签的整行（多行 JSX 文字）同样要像正文；只有行首片段能是上一行的续行
    if (piece && isProse(piece, continuation && index === 0)) values.push(piece)
  })
  return values
}

/** 从配置文件的一行提取展示字段的字符串值 */
export function copyValuesInConfigLine(line) {
  const values = []
  for (const match of line.matchAll(STRING_LITERAL)) {
    const value = match[0].slice(1, -1)
    const key = /(\w+)['"]?\s*:\s*$/.exec(line.slice(0, match.index))?.[1]
    if (!/\p{L}/u.test(value)) continue
    if (
      (key && REPO_CONFIG.configCopyKeys.test(key) && !/^(?:https?:|mailto:)|@/.test(value)) ||
      CJK.test(value)
    )
      values.push(value)
  }
  return values
}

// ---------- 读 diff ----------

/** 还原 git 用引号包起来的路径（含八进制转义的 UTF-8） */
export function unquotePath(raw) {
  if (!raw.startsWith('"')) return raw
  const bytes = []
  const body = raw.slice(1, -1)
  const simple = { n: 10, t: 9, r: 13, b: 8, f: 12, v: 11, a: 7, '"': 34, '\\': 92 }
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]
    if (ch !== '\\') {
      bytes.push(...Buffer.from(ch, 'utf8'))
      continue
    }
    const next = body[i + 1]
    if (/[0-7]/.test(next)) {
      bytes.push(Number.parseInt(body.slice(i + 1, i + 4), 8))
      i += 3
    } else {
      bytes.push(simple[next] ?? next.charCodeAt(0))
      i += 1
    }
  }
  return Buffer.from(bytes).toString('utf8')
}

function diffPath(raw, prefix) {
  const path = unquotePath(raw.trim())
  if (path === '/dev/null') return null
  return path.startsWith(prefix) ? path.slice(prefix.length) : path
}

/** 解析 `git diff -U0`：每个文件的删去行与新增行，以及它们在改动前后文件里的行号 */
export function parseDiff(diff) {
  const files = new Map()
  let current = null
  let oldPath = null
  let inHeader = false
  let oldNo = 0
  let newNo = 0
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) {
      inHeader = true
      current = null
      oldPath = null
    } else if (inHeader && line.startsWith('--- ')) {
      oldPath = diffPath(line.slice(4), 'a/')
    } else if (inHeader && line.startsWith('+++ ')) {
      const path = diffPath(line.slice(4), 'b/') ?? oldPath
      if (path) {
        if (!files.has(path))
          files.set(path, { removed: [], added: [], removedAt: [], addedAt: [] })
        current = files.get(path)
      }
    } else if (line.startsWith('@@')) {
      inHeader = false
      const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line)
      oldNo = Number(hunk?.[1] ?? 0)
      newNo = Number(hunk?.[2] ?? 0)
    } else if (!inHeader && current && line.startsWith('-')) {
      current.removed.push(line.slice(1))
      current.removedAt.push(oldNo++)
    } else if (!inHeader && current && line.startsWith('+')) {
      current.added.push(line.slice(1))
      current.addedAt.push(newNo++)
    }
  }
  return files
}

/**
 * 整个文件逐行算出「这一行开头是否在跨行注释里」（下标从 1 起，对应行号）。
 * diff 只给改动行，跨行注释（含 JSX 的 {/* … *\/}）中间的行看不到开头的 /*，要靠完整文件判断。
 */
export function commentStates(content) {
  const states = [false]
  let inComment = false
  for (const line of content.split('\n')) {
    states.push(inComment)
    inComment = stripComments(line, inComment)[1]
  }
  return states
}

function copyWords(lines, extract, startsInComment) {
  const counts = new Map()
  let inComment = false
  let continuation = false
  for (const [index, line] of lines.entries()) {
    // 有完整文件时按文件里的位置判断；没有时把以 * 开头的行（跨行注释的中间行）也当注释
    if (startsInComment) inComment = startsInComment[index] ?? inComment
    else if (!inComment && /^\s*\*(?!\*?\/)/.test(line)) continue
    const [code, still] = stripComments(line, inComment)
    inComment = still
    const values = extract(code, continuation)
    // 本行以正文结尾（不以标签、括号、逗号等结尾）时，下一行开头可能是同一句话的续行
    continuation = values.length > 0 && !/[<>{}()[\],;=]\s*$/.test(code)
    for (const value of values) {
      for (const word of value.split(/\s+/).filter(Boolean))
        counts.set(word, (counts.get(word) ?? 0) + 1)
    }
  }
  return counts
}

/** 删去与新增的文案词（含次数）不同则返回第一个不同的词 */
function firstCopyDifference({ removed, added, removedAt, addedAt }, extract, source) {
  const at = (states, lines) => states && lines?.map((line) => states[line] ?? false)
  const before = copyWords(
    removed,
    extract,
    at(source?.before && commentStates(source.before), removedAt),
  )
  const after = copyWords(added, extract, at(source?.after && commentStates(source.after), addedAt))
  for (const [word, count] of after)
    if (before.get(word) !== count) return { word, kind: '新增或改为' }
  for (const [word, count] of before)
    if (after.get(word) !== count) return { word, kind: '删去或改掉' }
  return null
}

/**
 * 返回改了界面文字的文件及原因。sources：路径 → { before, after } 完整文件内容，
 * 用来判断改动行是否在跨行注释里；缺省时退回只看改动行本身。
 */
export function findUiCopyChanges(files, diff = '', sources = new Map()) {
  const parsed = parseDiff(diff)
  const hits = []
  for (const path of files) {
    if (isCopyFile(path)) {
      hits.push({ path, reason: '文案文件' })
      continue
    }
    const extract = REPO_CONFIG.configFiles.includes(path)
      ? copyValuesInConfigLine
      : isTsxCandidate(path)
        ? copyValuesInTsxLine
        : null
    const change = extract && parsed.get(path)
    if (!change) continue
    const difference = firstCopyDifference(change, extract, sources.get(path))
    if (difference)
      hits.push({ path, reason: `${difference.kind}文字「${difference.word.slice(0, 60)}」` })
  }
  return hits
}

// ---------- 检查说明 ----------

const NONE_LIKE =
  /^(?:无|没有|暂无|不涉及|未涉及|none|nothing|n\/?a|nil|null|tbd|todo|待补|待填|略|同上|见上|已复审|已审查?|已完成|已处理|ok|done|yes|是)(?![\p{L}\p{N}])/iu

// 工具或人加在说明末尾的署名，不算任何一项的内容
const SIGNATURE_LINE =
  /^\s*(?:🤖|Co-Authored-By:|Signed-off-by:|Reviewed-by:|Generated (?:with|by)\b|Sent from\b|-{2,}\s*$|(?:—{1,2}|–|--)\s*\S{1,30}$|_{3,}\s*$|\*{3,}\s*$)/i

// 原始意见位置：链接，或带扩展名的文件路径 / 绝对、家目录、环境变量开头的路径
// 路径后可直接跟说明括号，如 `a/b.md`（两次复审）
const LINK_OR_PATH =
  /https?:\/\/\S+|(?:^|[\s`(（「：:])(?:(?:~|\$\w+|\.{1,2})?\/)?(?:[\p{L}\p{N}_.@-]+\/)+[\p{L}\p{N}_@-]+\.[A-Za-z0-9]{1,8}(?=$|[\s`)）(（」，。,;；])|(?:^|[\s`(（「：:])(?:~|\$\w+)?\/(?:[\p{L}\p{N}_.@-]+\/)*[\p{L}\p{N}_.@-]+\/?(?=$|[\s`)）(（」，。,;；])/u

function normalizeValue(text) {
  return text
    .split('\n')
    .filter((line) => !SIGNATURE_LINE.test(line))
    .map((line) =>
      line
        .replace(/^\s*(?:>\s*)*(?:[-*+]|\d+[.)])\s+/, '')
        .replace(/[*_~`]/g, '')
        .trim(),
    )
    .filter(Boolean)
    .join(' ')
    .replace(/^[「『“"'\s]+|[」』”"'\s]+$/g, '')
}

/** 取出「界面文字 Neon 复审」一栏可见的正文：先去掉全文的 HTML 注释再找标题；没有返回 null */
export function extractSection(body) {
  const visible = (body ?? '').replace(/\r\n?/g, '\n').replace(/<!--[\s\S]*?(?:-->|$)/g, '')
  const lines = visible.split('\n')
  const start = lines.findIndex((line) =>
    /^#{1,6}\s*\**\s*界面文字\s*Neon\s*复审\s*\**\s*#*\s*$/i.test(line.trim()),
  )
  if (start === -1) return null
  const rest = lines.slice(start + 1)
  const end = rest.findIndex((line) => /^#{1,6}\s/.test(line.trim()))
  return (end === -1 ? rest : rest.slice(0, end)).join('\n').trim()
}

/** 按三项字段拆开这一栏；返回 { 字段 key: 值 }，没写的字段不出现 */
export function parseFields(section) {
  const result = {}
  let current = null
  for (const line of section.split('\n')) {
    const head = line.replace(/^\s*(?:[-*+]|\d+[.)])?\s*/, '').replace(/^[*_]+/, '')
    const field = FIELDS.find((f) => new RegExp(`^${f.pattern.source}`, 'i').test(head))
    const colon = head.search(/[:：]/)
    if (field && colon !== -1) {
      current = field.key
      result[current] = head.slice(colon + 1).replace(/^[*_]+/, '')
    } else if (current) {
      result[current] += `\n${line}`
    }
  }
  for (const key of Object.keys(result)) result[key] = normalizeValue(result[key])
  return result
}

/** 返回缺少实际内容的字段名 */
export function missingFields(section) {
  const values = parseFields(section)
  return FIELDS.filter(({ key }) => {
    const value = values[key] ?? ''
    if (!value || NONE_LIKE.test(value) || !/[\p{L}\p{N}]/u.test(value)) return true
    // 原始意见要给出存放位置：路径或链接
    return key === 'neon' && !LINK_OR_PATH.test(value)
  }).map(({ label }) => label)
}

const FIX = [
  '怎么修：',
  '1. 把改动的界面文字交 Gemini 4 Neon 复审：agy --model gemini-4-neon-high -p="<这一页给谁用、要人做成什么、现在的文字>"，原始输出存进私有证据目录（EVIDENCE_DIR）。',
  `2. 在合并请求说明的「## ${SECTION_TITLE}」一栏（不要放在 <!-- --> 注释里）填好三项：`,
  '   - 文案改动：改了哪些界面文字（改前 → 改后）',
  '   - Neon 原始意见：原始输出的文件路径或链接（「见群聊」「稍后整理」不算）',
  '   - 采纳和未采纳：采纳了哪些、没采纳哪些及理由；全部采纳就写「全部采纳，没有未采纳项」',
  '   不能只写「无」「已复审」之类。',
  '3. 保存说明后检查会自动重跑（编辑说明即触发），也可在检查页面手动重跑。',
].join('\n')

/** @returns {{ ok: boolean, message: string }} */
export function checkUiCopyReview({ body, files, diff = '', sources }) {
  const hits = findUiCopyChanges(files, diff, sources)
  if (hits.length === 0) return { ok: true, message: '本次没有改界面文字，不要求复审记录。' }
  const list = hits.map((hit) => `  - ${hit.path}（${hit.reason}）`).join('\n')
  const section = extractSection(body)
  let problem = null
  if (section === null) {
    problem = `合并请求说明里没有可见的「## ${SECTION_TITLE}」一栏（放在注释里的不算）。`
  } else {
    const missing = missingFields(section)
    if (missing.length > 0)
      problem = `「${SECTION_TITLE}」一栏缺少实际内容：${missing.map((m) => `「${m}」`).join('、')}。`
  }
  if (!problem) return { ok: true, message: `已记录界面文字复审（涉及 ${hits.length} 个文件）。` }
  return { ok: false, message: `${problem}\n本次改了界面文字的文件：\n${list}\n\n${FIX}` }
}

// ---------- 从 git 读取变更 ----------

function git(args, cwd) {
  return execFileSync('git', ['-c', 'core.quotePath=false', ...args], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  })
}

/** 与基准分支比较（三点 diff：只看本分支的改动） */
export function collectChanges(base, cwd = process.cwd()) {
  const range = `${base}...HEAD`
  const files = git(['diff', '--name-only', '-z', range], cwd).split('\0').filter(Boolean)
  const diff = git(
    ['diff', '-U0', '--no-color', '--no-ext-diff', range, '--', ...DIFF_PATHSPECS],
    cwd,
  )
  // 改动前后的完整文件：判断改动行是否落在跨行注释里（三点 diff 的「改动前」是合并基点）
  const mergeBase = git(['merge-base', base, 'HEAD'], cwd).trim()
  const show = (ref, path) => {
    try {
      return git(['show', `${ref}:${path}`], cwd)
    } catch {
      return ''
    }
  }
  const sources = new Map()
  for (const path of parseDiff(diff).keys())
    sources.set(path, { before: show(mergeBase, path), after: show('HEAD', path) })
  return { files, diff, sources }
}

function main(argv, env) {
  const { values } = parseArgs({ args: argv, options: { base: { type: 'string' } } })
  if (!values.base) {
    console.error(
      '用法：PR_BODY=<说明> node scripts/ci/check-ui-copy-review.mjs --base origin/main',
    )
    process.exit(2)
  }
  const { files, diff, sources } = collectChanges(values.base)
  const result = checkUiCopyReview({ body: env.PR_BODY ?? '', files, diff, sources })
  if (result.ok) {
    console.log(result.message)
  } else {
    console.error(result.message)
    process.exit(1)
  }
}

if (isMain(import.meta.url)) main(process.argv.slice(2), process.env)

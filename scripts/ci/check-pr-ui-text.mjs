// 合并请求说明的「界面文字 Neon 复审」一栏（dev-flow「界面上的文字」）：每个合并请求都要有这一栏；
// 改了界面文字时，「文案改动」「Neon 原始意见」「采纳与不采纳」三项都要写实际内容。
// 用法：PR_BODY=<说明> node scripts/ci/check-pr-ui-text.mjs <base> [head]
import { execFileSync } from 'node:child_process'
import { isMain } from '../lib/is-main.mjs'

export const SECTION = '界面文字 Neon 复审'
export const FIELDS = ['文案改动', 'Neon 原始意见', '采纳与不采纳']
const HOW_TO =
  `在合并请求说明里加「## ${SECTION}」一栏（模板见 .github/pull_request_template.md）。` +
  `改了界面文字时三项都写实际内容：${FIELDS.map((f) => `「${f}：」`).join('')}——改了哪些文字、` +
  'Gemini 4 Neon（agy -p --model gemini-4-neon-high）原始意见放在哪、哪些采纳哪些不采纳及理由' +
  '（全部采纳就写「全部采纳，没有未采纳项」）；没改界面文字写「无」。改完说明后检查会自动重跑。'

// ── 说明里的栏目 ────────────────────────────────────────────────

/** 取出可见的「界面文字 Neon 复审」一栏正文：先去掉全部 HTML 注释与署名行；没有这一栏返回 null */
export function reviewSection(body) {
  const lines = (body ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/<!--[\s\S]*?(?:-->|$)/g, '')
    .split('\n')
    .filter((line) => !/^\s*(?:🤖|Co-Authored-By:)/.test(line))
  const start = lines.findIndex((line) =>
    new RegExp(`^#{1,6}\\s*${SECTION}\\s*#*\\s*$`).test(line.trim()),
  )
  if (start < 0) return null
  const level = /^#+/.exec(lines[start].trim())[0].length
  const rest = lines.slice(start + 1)
  const end = rest.findIndex((line) => {
    const heading = /^(#{1,6})\s/.exec(line.trim())
    return heading && heading[1].length <= level
  })
  return (end < 0 ? rest : rest.slice(0, end)).join('\n').trim()
}

/** 去掉 Markdown 记号后的纯文字 */
const plain = (text) =>
  text
    .replace(/[*_`~>#]/g, '')
    .replace(/^\s*[-+]\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim()

/** 不算填写的写法：无、没有、已复审、同上、待补等（去掉标点后比较） */
const PLACEHOLDER =
  /^(?:无|没有|暂无|无需|不适用|已复审|已审|已过|同上|见上|待补|todo|tbd|none|no|n\/?a)$/i
export const isNone = (text) => PLACEHOLDER.test(plain(text).replace(/[。.,，;；:：!！\s]+$/g, ''))

/** 按三项字段拆开：「- 文案改动：…」，字段值可以续写到下一项之前 */
export function reviewFields(section) {
  const fields = {}
  let current = null
  for (const line of section.split('\n')) {
    const text = plain(line)
    const field = FIELDS.find((name) =>
      new RegExp(`^${name.replace(' ', '\\s*')}\\s*[:：]`, 'i').test(text),
    )
    if (field) {
      current = field
      fields[field] = text.replace(/^[^:：]*[:：]/, '').trim()
    } else if (current && text) fields[current] = `${fields[current]} ${text}`.trim()
  }
  return fields
}

// ── 改动里的界面文字 ────────────────────────────────────────────

/** 纯文案文件：按路径判断 */
const COPY_FILE = [
  /^(?:apps\/web|plugins\/[^/]+)\/messages\/.+\.json$/,
  /^packages\/email\/src\/messages\.ts$/,
]
/** 页面与邮件代码：按差异块比较改动前后的文字 */
const UI_SOURCE = /^(?:apps\/web\/src|plugins\/[^/]+\/src|packages\/(?:ui|email)\/src)\/.+\.tsx?$/
const TEST_FILE = /(?:\.(?:test|spec|stories)\.tsx?|\.d\.ts)$/
/** 根配置只比较给人看的文字（带空格的英文或中文），开关、地址、编号不算 */
const ROOT_CONFIG = /^template\.config\.ts$/

const CJK = /[㐀-鿿豈-﫿]/
const READABLE_ATTR =
  /\b(?:aria-label|aria-description|placeholder|title|alt|label)=(?:"([^"]*)"|'([^']*)'|\{\s*(?:"([^"]*)"|'([^']*)'|`([^`$]*)`)\s*\})/g
const LEADING_CODE =
  /^(?:return|export|import|const|let|var|if|else|case|default|type|interface|async|await|function|from|as|new|throw|break|continue|yield|typeof|in|of|extends|implements|enum|declare|namespace|static|public|private|protected|readonly|abstract)\b/

/** 去掉注释：整行注释、行尾 // 注释、块注释与 JSX 注释 */
function stripComments(line) {
  const code = line.trim()
  if (/^(?:\/\/|\/\*|\*)/.test(code)) return ''
  return code
    .replace(/\{\s*\/\*.*?\*\/\s*\}/g, '')
    .replace(/\/\*.*?\*\//g, '')
    .replace(/(^|[^:'"`])\/\/.*$/, '$1')
}

/** 一行代码里给人看的文字：可读属性、JSX 文本、中文字符串与 m.*() 文案键 */
export function textsInLine(line, { tsx = true } = {}) {
  const code = stripComments(line)
  if (!code) return []
  const texts = []
  for (const match of code.matchAll(/\bm\.([A-Za-z0-9_]+)\s*\(/g)) texts.push(`m.${match[1]}()`)
  if (tsx) {
    for (const match of code.matchAll(READABLE_ATTR)) {
      const value = match.slice(1).find((v) => v !== undefined) ?? ''
      if (/[A-Za-z]|[㐀-鿿]/.test(value)) texts.push(`attr:${value.trim()}`)
    }
    // 标签之间的文字：>Save changes<、>保存<、>Save {count}
    // 「=>」「->」与比较运算不算；文字里有括号、&&、|| 的多半是代码
    for (const match of code.matchAll(
      /(?<![=\-\s])>([^<>{}=;]*[A-Za-z㐀-鿿][^<>{}=;]*?)\s*(?=<|\{|$)/g,
    )) {
      const text = match[1].trim()
      if (text && !/[()]|&&|\|\||^[|&?:,.]/.test(text)) texts.push(`jsx:${text}`)
    }
    // 独占一行的 JSX 文字：中文，或两个以上英文单词，且不像代码
    if (
      !/[<>{}()=;'"`[\]]/.test(code) &&
      !LEADING_CODE.test(code) &&
      (CJK.test(code) || /[A-Za-z]+\s+[A-Za-z]+/.test(code)) &&
      !/[,:]$/.test(code)
    )
      texts.push(`jsx:${code}`)
  }
  for (const match of code.matchAll(/(["'`])((?:(?!\1)[^\\]|\\.)*?)\1/g))
    if (CJK.test(match[2])) texts.push(`str:${match[2]}`)
  return texts
}

/** 根配置里给人看的文字：带空格的英文或中文字符串 */
function configTexts(line) {
  const code = stripComments(line)
  const texts = []
  for (const match of code.matchAll(/(["'`])((?:(?!\1)[^\\]|\\.)*?)\1/g))
    if (CJK.test(match[2]) || /[A-Za-z]+\s+[A-Za-z]+/.test(match[2])) texts.push(match[2])
  return texts
}

const sameTexts = (a, b) =>
  a.length === b.length && [...a].sort().join('\0') === [...b].sort().join('\0')

/** 解析 git diff --unified=0（core.quotePath=false）输出：每个文件的差异块（删去的行、加上的行） */
export function parseDiff(diff) {
  const files = new Map()
  let file = null
  let hunk = null
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) {
      file = null
      hunk = null
      continue
    }
    const from = /^--- (?:a\/(.+)|\/dev\/null)$/.exec(line)
    if (from) {
      file = { from: from[1] ?? null, to: null, hunks: [] }
      continue
    }
    const to = /^\+\+\+ (?:b\/(.+)|\/dev\/null)$/.exec(line)
    if (to && file) {
      file.to = to[1] ?? null
      files.set(file.to ?? file.from, file)
      continue
    }
    if (line.startsWith('@@') && file) {
      hunk = { removed: [], added: [] }
      file.hunks.push(hunk)
      continue
    }
    if (!hunk) continue
    if (line.startsWith('-')) hunk.removed.push(line.slice(1))
    else if (line.startsWith('+')) hunk.added.push(line.slice(1))
  }
  return files
}

/** 改动里改了界面文字的文件。names 为 git diff --name-only -z 的路径（新增、修改、删除） */
export function uiTextFiles(diff, names = [...parseDiff(diff).keys()]) {
  const parsed = parseDiff(diff)
  const changed = new Set()
  for (const name of names) {
    if (COPY_FILE.some((pattern) => pattern.test(name))) {
      changed.add(name)
      continue
    }
    const file = parsed.get(name)
    if (!file) continue
    const extract = ROOT_CONFIG.test(name)
      ? configTexts
      : UI_SOURCE.test(name) && !TEST_FILE.test(name)
        ? (line) => textsInLine(line, { tsx: name.endsWith('.tsx') })
        : null
    if (!extract) continue
    // 同一差异块里改动前后的文字（值与次数）相同，就是只改了逻辑
    if (file.hunks.some((h) => !sameTexts(h.removed.flatMap(extract), h.added.flatMap(extract))))
      changed.add(name)
  }
  return [...changed].sort()
}

/** 返回报错文字；通过时返回 null */
export function checkPrUiText({ body, diff, names }) {
  const section = reviewSection(body)
  if (section === null) return `合并请求说明缺少「${SECTION}」一栏（写在注释里不算）。${HOW_TO}`
  if (!plain(section)) return `「${SECTION}」一栏是空的。${HOW_TO}`
  const files = uiTextFiles(diff, names)
  if (files.length === 0) return null
  const list = `改到界面文字的文件：\n${files.map((file) => `- ${file}`).join('\n')}\n`
  const fields = reviewFields(section)
  const missing = FIELDS.filter((name) => !fields[name] || isNone(fields[name]))
  if (missing.length === 0) return null
  if (/^(?:无|没有|暂无|none|n\/?a)[。.]?$/i.test(plain(section)))
    return `这个合并请求改了界面文字，「${SECTION}」一栏不能写「无」。${list}${HOW_TO}`
  return `「${SECTION}」一栏缺少：${missing.map((name) => `「${name}」`).join('、')}（没写或只写了「无」「已复审」）。${list}${HOW_TO}`
}

if (isMain(import.meta.url)) {
  const [base, head = 'HEAD'] = process.argv.slice(2)
  if (!base) {
    console.error('用法：PR_BODY=<说明> node scripts/ci/check-pr-ui-text.mjs <base> [head]')
    process.exit(2)
  }
  const git = (args) =>
    execFileSync('git', ['-c', 'core.quotePath=false', ...args], {
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
    })
  const range = `${base}...${head}`
  const names = git(['diff', '--no-renames', '--name-only', '-z', range])
    .split('\0')
    .filter(Boolean)
  const diff = git(['diff', '--no-renames', '--unified=0', range])
  const error = checkPrUiText({ body: process.env.PR_BODY ?? '', diff, names })
  if (error) {
    console.log(`::error title=${SECTION}::${error.replace(/%/g, '%25').replace(/\n/g, '%0A')}`)
    process.exit(1)
  }
  console.log(`「${SECTION}」一栏已填写`)
}

// 合并请求说明的「界面文字 Neon 复审」一栏（dev-flow「界面上的文字」）：每个合并请求都要有这一栏；
// 改了界面文字（文案文件、邮件文字、页面里写死的字符串）时不能只写「无」。
// 用法：PR_BODY=<说明> node scripts/ci/check-pr-ui-text.mjs <base> [head]
import { execFileSync } from 'node:child_process'
import { isMain } from '../lib/is-main.mjs'

export const SECTION = '界面文字 Neon 复审'
const HOW_TO =
  `在合并请求说明里加「## ${SECTION}」一栏（模板见 .github/pull_request_template.md）：` +
  '写改了哪些界面文字、Gemini 4 Neon（agy -p --model gemini-4-neon-high）原始意见放在哪、采纳和不采纳的理由；' +
  '没改界面文字写「无」。改完说明后检查会自动重跑。'

/** 取出「界面文字 Neon 复审」一栏的正文（去掉注释）；没有这一栏返回 null */
export function reviewSection(body) {
  const lines = (body ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/<!--[\s\S]*?-->/g, '')
    .split('\n')
  const start = lines.findIndex((line) => new RegExp(`^#{1,6}\\s*${SECTION}\\s*#*\\s*$`).test(line))
  if (start < 0) return null
  const level = /^#+/.exec(lines[start])[0].length
  const rest = lines.slice(start + 1)
  const end = rest.findIndex((line) => {
    const heading = /^(#{1,6})\s/.exec(line)
    return heading && heading[1].length <= level
  })
  return (end < 0 ? rest : rest.slice(0, end)).join('\n').trim()
}

const NONE = /^(?:[-*]\s*)?(?:无|没有|none|n\/a|na)[。.]?$/i

const MESSAGE_FILE = /^(?:apps\/web|plugins\/[^/]+)\/messages\/.+\.json$/
const EMAIL_TEXT = /^packages\/email\/src\/messages\.ts$/
const PAGE_SOURCE = /^(?:apps\/web\/src|plugins\/[^/]+\/src|packages\/ui\/src)\/.+\.tsx$/
const TEST_FILE = /\.(?:test|spec|stories)\.tsx$/

/** 新增的页面代码行里是否有写死给人看的文字（中文、JSX 文本、常见文字属性） */
export function hasLiteralText(line) {
  const code = line.trim()
  if (/^(?:\/\/|\/\*|\*)/.test(code)) return false
  const withoutComment = code.replace(/\s\/\/.*$/, '').replace(/\/\*.*?\*\//g, '')
  if (/[㐀-鿿]/.test(withoutComment)) return true
  if (/>\s*[A-Za-z][^<>{}]*[A-Za-z][^<>{}]*</.test(withoutComment)) return true
  return /\b(?:title|placeholder|aria-label|alt|label)="[^"]*[A-Za-z]{2,}[^"]*"/.test(
    withoutComment,
  )
}

/** 改动里涉及界面文字的文件：diff 为 git diff --unified=0 的输出 */
export function uiTextFiles(diff) {
  const files = new Set()
  let file = null
  for (const line of diff.split('\n')) {
    const header = /^\+\+\+ b\/(.+)$/.exec(line)
    if (header) {
      file = header[1]
      if (MESSAGE_FILE.test(file) || EMAIL_TEXT.test(file)) files.add(file)
      continue
    }
    if (line.startsWith('+++ ')) {
      file = null
      continue
    }
    if (
      file &&
      line.startsWith('+') &&
      PAGE_SOURCE.test(file) &&
      !TEST_FILE.test(file) &&
      hasLiteralText(line.slice(1))
    )
      files.add(file)
  }
  // 删掉的文案文件也算改了界面文字
  for (const match of diff.matchAll(/^--- a\/(.+)\n\+\+\+ \/dev\/null$/gm))
    if (MESSAGE_FILE.test(match[1]) || EMAIL_TEXT.test(match[1])) files.add(match[1])
  return [...files].sort()
}

/** 返回报错文字；通过时返回 null */
export function checkPrUiText({ body, diff }) {
  const section = reviewSection(body)
  if (section === null) return `合并请求说明缺少「${SECTION}」一栏。${HOW_TO}`
  if (section === '') return `「${SECTION}」一栏是空的。${HOW_TO}`
  const files = uiTextFiles(diff)
  if (files.length > 0 && NONE.test(section))
    return (
      `这个合并请求改了界面文字，「${SECTION}」一栏不能写「无」。改到的文件：\n` +
      files.map((file) => `- ${file}`).join('\n') +
      `\n${HOW_TO}`
    )
  return null
}

if (isMain(import.meta.url)) {
  const [base, head = 'HEAD'] = process.argv.slice(2)
  if (!base) {
    console.error('用法：PR_BODY=<说明> node scripts/ci/check-pr-ui-text.mjs <base> [head]')
    process.exit(2)
  }
  const diff = execFileSync('git', ['diff', '--no-renames', '--unified=0', `${base}...${head}`], {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  })
  const error = checkPrUiText({ body: process.env.PR_BODY ?? '', diff })
  if (error) {
    console.log(`::error title=${SECTION}::${error.replace(/\n/g, '%0A')}`)
    process.exit(1)
  }
  console.log(`「${SECTION}」一栏已填写`)
}

#!/usr/bin/env node
// pvuv 广告位标记检查：2026-12-20 版 f.js（证据库 pvuv-fjs/2026-12-20-47d09fc45908.pretty.js）在页面上
// 找到 `[data-<命名空间>-slot]` 或 `[data-pvuv-slot]` 时，会从 f.js 所在主机加载未经复核的 fs.js（第 1244–1272 行，
// 选择器在第 1249 行）。命名空间按 f.js 的读取规则：第 37 行从 f.js 的 script 元素读 `data-ns`
// （须匹配 /^[a-z][a-z0-9]{1,15}$/），第 47 行 F = "data-" + (ns || "pvuv") + "-"，第 48 行 Q = "data-pvuv-"。
// 本站加载器（pvuv-loader.ts）不设 data-ns，所以禁止的是 data-pvuv-slot。加载器只认一种写法设置命名空间：
// `script.setAttribute('data-ns', '<字面量>')`，此时同时禁止 data-<该值>-slot；其他写法（大写属性名、dataset.ns、
// 变量值等）无法可靠识别，直接报错。
// 这是源码字面量守卫：扫描可渲染的源码、文案与内容（测试、e2e、夹具、scripts 与 .md 说明文件不扫），认得标签属性、
// 属性名字符串、选择器里直接写出的完整属性名与 dataset 直接赋值；项目约定不动态构造 pvuv 广告位属性，运行时拼出的属性名不在覆盖范围内。
// 已知限制：经 Object.assign 写 dataset（如 `Object.assign(el.dataset, { ns: 'x' })` 或 `{ pvuvSlot: 'a' }`）
// 设命名空间或广告位，本检查识别不了；项目不这样写，复核时按 docs/runbooks/pvuv-fjs.md 人工确认。
// 已知误报：JSX title 等属性值或正文、文案里恰好等于属性名的字符串、被注释掉的标签可能被拦下，误报时改写法或加说明。
// 已知漏报（少见写法，靠人工复核）：JSX 属性值以反斜杠结尾时其后的标记；JSON 字符串里转义引号的 HTML 属性
// （如 "<div data-pvuv-slot=\"x\">"）；嵌套 JSX 正文带撇号时外层的标记；`setAttribute (` 括号前有空格或首参前有注释的
// 无插值模板字面量；无插值模板字面量作对象键再展开到 JSX（`{...{[`data-pvuv-slot`]: "x"}}`）。
// 本检查只拦已覆盖写法的已跟踪源码，其余写法靠人工复核。
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isMain } from './lib/is-main.mjs'

export const LOADER = 'apps/web/src/features/analytics/pvuv-loader.ts'
const REASON = 'pvuv 的 f.js 见到这个标记会从 www.pvuv.ai 加载未经复核的 fs.js（广告位脚本）'
const HOW =
  '改用项目自有、不是 data-<pvuv 命名空间>-slot 形式的属性名，或去掉该标记；确需 pvuv 广告位时先按 docs/runbooks/pvuv-fjs.md 复核 fs.js'
const NS_HOW =
  "pvuv 命名空间只能写成 script.setAttribute('data-ns', '<小写字母开头、2–16 位小写字母数字>')，以便本检查覆盖 data-<ns>-slot"

/** 扫描的根目录：可渲染源码、文案、内容与 public 下页面会加载的脚本和 html */
const ROOTS = [
  'apps/web/src',
  'apps/web/content',
  'apps/web/messages',
  'apps/web/messages-admin',
  'apps/web/public',
  'plugins',
  'packages/ui',
]
/** 不扫的目录：测试、e2e、夹具、工程脚本、维护工具与构建产物 */
const EXCLUDED_DIR =
  /(^|\/)(__tests__|__fixtures__|fixtures|tests?|e2e|e2e-live|scripts|dist|node_modules)\/|^(packages\/ui|plugins\/[^/]+)\/tools\//
/** 工程文件：包清单、TS/构建/测试配置、组件锁文件，不参与渲染 */
const PROJECT_FILE =
  /(^|\/)(package\.json|tsconfig[^/]*\.json|turbo\.jsonc?|components\.lock\.json|(vite|vitest|playwright)\.[^/]*config\.[cm]?[jt]s|[^/]*\.config\.[cm]?[jt]s)$/
/** 可渲染源码、文案与 raw import 渲染的 html 片段；.md 说明文件（如 packages/ui/UPSTREAM.md）不扫，内容目录另认 .md */
const SOURCE_EXT = /\.(?:[cm]?[jt]sx?|json|ya?ml|mdx|html?)$/

/**
 * 扫描范围：web 源码、内容（.md/.mdx）与文案（messages、messages-admin）、构建期生成内容 HTML 的
 * content-collections.ts、插件（plugin.ts、routes、src、messages 等）、共享 UI、public 下的 js 与 html，
 * 以及上述目录里会被 raw import 渲染的 .html 片段。
 * 测试、e2e、夹具、scripts/、packages/ui 与插件根下的 tools/、dist/、node_modules/、.md 说明文件与工程文件
 * （package.json、tsconfig*.json、各类 *.config.*）不扫。
 */
export function isScanned(path) {
  if (path === 'apps/web/content-collections.ts') return true
  if (!ROOTS.some((root) => path.startsWith(`${root}/`))) return false
  if (EXCLUDED_DIR.test(path) || PROJECT_FILE.test(path)) return false
  if (/\.(test|spec|d)\.[cm]?[jt]sx?$/.test(path)) return false
  if (path.startsWith('apps/web/public/')) return /\.(?:[cm]?js|html?)$/.test(path)
  if (path.startsWith('apps/web/content/')) return /\.md$/.test(path) || SOURCE_EXT.test(path)
  return SOURCE_EXT.test(path)
}

/** 去掉 JS 注释，保留字符串字面量（注释里提到 data-ns 不算配置） */
export function stripComments(text) {
  return text.replace(
    /(["'])(?:\\.|(?!\1)[^\\\n])*\1|`(?:\\[\s\S]|[^\\`])*`|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
    (token) => (token.startsWith('/') ? '' : token),
  )
}

const ACCEPTED_NS = /\.setAttribute\(\s*(['"])data-ns\1\s*,\s*(['"])([a-z][a-z0-9]{1,15})\2\s*\)/g
/** 认可写法之外提到命名空间配置的形式：任意大小写的 data-ns、dataset.ns / dataset['ns'] */
const OTHER_NS = /data-ns\b|\bdataset\s*(?:\.\s*ns\b|\[\s*['"`]ns['"`]\s*\])/i

/** pvuv-loader.ts 设置的 data-ns（只看代码，不看注释）；返回 { namespaces, problems } */
export function loaderNamespaces(loaderText) {
  const code = stripComments(loaderText)
  const namespaces = ['pvuv']
  for (const match of code.matchAll(ACCEPTED_NS)) namespaces.push(match[3])
  const rest = code.replace(ACCEPTED_NS, '')
  const problems = OTHER_NS.test(rest)
    ? [`${LOADER}: 用了无法识别的 pvuv 命名空间配置写法。${NS_HOW}`]
    : []
  return { namespaces: [...new Set(namespaces)], problems }
}

/**
 * 逐个找 `<标签`，按引号与花括号深度走到标签结束的 `>`，返回顶层（不在属性值里）的属性名。
 * 属性值里的比较（`a={b > c}`）与嵌套元素（`icon={<Icon />}`）不会提前结束标签；嵌套元素本身作为另一个标签单独解析。
 */
export function tagAttributeNames(text) {
  const names = []
  for (const match of text.matchAll(/<[A-Za-z][\w.:-]*/g)) {
    let depth = 0
    let quote = ''
    let name = ''
    let prev = ' '
    const flush = () => {
      if (name) names.push(name)
      name = ''
    }
    for (let i = match.index + match[0].length; i < text.length; i++) {
      const char = text[i]
      if (quote) {
        if (char === '\\') i++
        else if (char === quote) quote = ''
      } else if (depth > 0) {
        if (char === '{') depth++
        else if (char === '}') depth--
        else if (char === '"' || char === "'" || char === '`') quote = char
      } else if (char === '>' || char === '<') {
        flush()
        break
      } else if (char === '{') {
        flush()
        depth++
      } else if (char === '"' || char === "'") {
        flush()
        quote = char
      } else if (/[\s=/]/.test(char)) {
        flush()
      } else if (name || /\s/.test(prev)) name += char
      prev = char
    }
  }
  return names
}

/**
 * f.js 用 querySelector('[data-<ns>-slot]') 找标记，所以只认完整属性名出现在这些位置：
 * - JSX/HTML 标签里的属性（`<div data-pvuv-slot>`、`data-pvuv-slot="x"`，HTML 属性名不分大小写）；
 * - 整个字符串字面量就是属性名（setAttribute / 对象键 / JSX 展开，`'data-pvuv-slot'`），
 *   以及 *Attribute(…) 调用里不带插值的模板字面量（`` setAttribute(`data-pvuv-slot`, …) ``）；
 * - 选择器里的属性（`[data-pvuv-slot]`、`[data-pvuv-slot="x"]`）；
 * - dataset 写法（驼峰 <ns>Slot，点号或方括号，允许空白）。
 * 更长的属性名（data-pvuv-slot-label）与正文里提到的字样不算。
 * 已知限制（会误报）：JSX 里 title 等属性值或正文恰好等于属性名的字符串、文案里恰好等于属性名的字符串、
 * 被注释掉的标签。误报时改写法（如改成描述性文字）或在旁边加说明。
 * 已知漏报：见文件头「已知漏报」。
 */
function slotPatterns(ns) {
  const name = `data-${ns}-slot`
  return [
    (text) => tagAttributeNames(text).some((attr) => attr.toLowerCase() === name),
    new RegExp(`(['"])${name}\\1`, 'i'),
    new RegExp(`Attribute\\w*\\(\\s*(?:[^,()]*,\\s*)?\`${name}\``, 'i'),
    new RegExp(`\\[\\s*${name}\\s*(?:[~|^$*]?=|\\])`, 'i'),
    new RegExp(`\\bdataset\\s*(?:\\.\\s*|\\[\\s*['"\`])${ns}Slot(?![\\w$])`),
  ].map((pattern) => (typeof pattern === 'function' ? pattern : (text) => pattern.test(text)))
}

/** 返回违规说明；files 为 [{ path, text }] */
export function pvuvSlotProblems(files, namespaces = ['pvuv']) {
  const problems = []
  for (const { path, text } of files)
    for (const ns of namespaces)
      if (slotPatterns(ns).some((matches) => matches(text)))
        problems.push(`${path}: 出现 data-${ns}-slot。${REASON}。改法：${HOW}`)
  return problems
}

/** 按原始路径枚举已提交文件：-z 输出不给非 ASCII 路径加引号转义 */
export function listFiles(cwd = process.cwd()) {
  return execFileSync('git', ['ls-files', '-z', '--', 'apps/web', 'plugins', 'packages/ui'], {
    cwd,
    encoding: 'utf8',
  })
    .split('\0')
    .filter((path) => path !== '' && isScanned(path))
}

/** 运行检查，返回退出码 */
export function run({ cwd = process.cwd(), log = console.log, error = console.error } = {}) {
  const paths = listFiles(cwd)
  const { namespaces, problems: nsProblems } = loaderNamespaces(
    readFileSync(join(cwd, LOADER), 'utf8'),
  )
  const problems = [
    ...nsProblems,
    ...pvuvSlotProblems(
      paths.map((path) => ({ path, text: readFileSync(join(cwd, path), 'utf8') })),
      namespaces,
    ),
  ]
  if (problems.length > 0) {
    error(`pvuv 广告位标记检查失败：\n${problems.join('\n')}`)
    return 1
  }
  log(`pvuv 广告位标记检查通过（${paths.length} 个文件，命名空间 ${namespaces.join(', ')}）`)
  return 0
}

if (isMain(import.meta.url)) process.exitCode = run()

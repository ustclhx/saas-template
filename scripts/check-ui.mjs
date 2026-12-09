#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import * as ts from 'typescript/unstable/ast'
import { createVirtualFileSystem } from 'typescript/unstable/fs'
import { API } from 'typescript/unstable/sync'
import { splitTopLevel } from '../packages/ui/tools/contrast.mjs'
import { classifyContext, classifySelector, parseCss } from './check-brand-contrast.mjs'
import { isMain } from './lib/is-main.mjs'
import { componentLockViolations } from './ui-lock.mjs'

const ROOT = resolve(import.meta.dirname, '..')
const PROJECT_INDEX =
  '// 项目自有组件入口。模板仅初始化此文件，后续组件与导出由衍生项目维护。\nexport {}\n'
const RULES = {
  'color-literal': '颜色应使用设计 token',
  'arbitrary-class': 'className 应使用 token 工具类，禁止任意值',
  'native-select': '请使用共享组件包的 Select',
  'browser-dialog': '请使用共享组件包的确认对话框',
  'native-font-size': '请使用字号角色',
  'off-scale-spacing': '间距只用阶梯内的档位',
  'chart-token':
    '图表色（--chart-*）只用于图表：请用共享组件包 charts 子路径的图表组件，其他界面用语义色（docs/design-system.md 图表色）',
}
// 规则引入的模板版本。衍生项目只能在同步引入该规则的那次（基准版本早于引入版本）用 --write-pending 登记存量；
// 未登记的规则早于基准记录，存量应修复或按文件登记 exceptions。新规则合并时在此登记下一个发布版本。
// 与升级说明 docs/upgrades/0.12.0.md 的版本一致；改版本号时同时改这里、该说明与 docs/design-system.md §9.4。
const RULE_SINCE = { 'native-font-size': '0.12.0', 'off-scale-spacing': '0.12.0' }
// 只有模板仓库才有、生成器不交付的文件（create-project.mjs 的 templateOnly），模板同步也不会带入衍生项目。
// 按文件判断，模板改名或 fork 后仍识别为模板。
const TEMPLATE_MARKERS = ['scripts/template-release.mjs', '.github/workflows/template-release.yml']
const EXCLUDED_DIRS = new Set([
  'node_modules',
  'dist',
  'build',
  'coverage',
  '.wrangler',
  '.output',
  '.turbo',
  '__tests__',
  '__snapshots__',
  'test',
  'tests',
  'generated',
  '__generated__',
  'paraglide',
  'admin.inlang',
  'paraglide-admin',
])
const COLOR =
  /(?<![\w#])#(?:[\da-f]{8}|[\da-f]{6}|[\da-f]{4}|[\da-f]{3})(?![\w-])|\b(?:rgba?|hsla?|oklch)\([^)]*\)/gi
// 方括号变体（如 aria-[current=page]:text-primary）仍使用 token，只拦截工具值/属性值。
// Tailwind v4 的 CSS 变量简写（p-(--gap)、z-(--z-sticky)）等同任意值，可绕过 token 与间距档位，一并拦截；
// 只有括号里恰好是一个已声明的 token 变量、且不是间距类时放行（见 arbitraryAllowed）。
// 末尾可带 Tailwind v4 的后置重要性标记 !（p-[13px]!、p-(--x)!）。
const ARBITRARY_CLASS =
  /(?<!\S)(?:[^\s]*-\[[^\]]+\]|[^\s]*-\([^\s]+\)|(?:[^\s]*:)?\[[^\]]+\])(?:\/[^\s]+)?!?(?=\s|$)/g
// docs/design-system.md §3.4 的间距档位（Tailwind 间距单位）。
export const SPACING_SCALE = [
  '0',
  'px',
  '0.5',
  '1',
  '1.5',
  '2',
  '3',
  '4',
  '6',
  '8',
  '12',
  '16',
  '24',
]
const SPACING_ALLOWED = new Set(SPACING_SCALE)
const SPACING_STEPS = SPACING_SCALE.filter((step) => step !== 'px').map(Number)
// 去掉变体前缀（utilityOf）后，匹配 p*、m*、gap*、space-x/y-* 的数值档（含 ! 与负值）；
// 任意值（方括号）与变量简写不是数值档，由 arbitrary-class 处理。
const SPACING_UTILITY = '!?-?(?:p[xytrblse]?|pb[se]|m[xytrblse]?|mb[se]|gap(?:-[xy])?|space-[xy])'
const SPACING_CLASS = new RegExp(`^${SPACING_UTILITY}-(\\d+(?:\\.\\d+)?|px)!?$`)
const SPACING_VARIABLE = new RegExp(`^${SPACING_UTILITY}-\\(`)
// 括号里只能是一个变量名；Tailwind 把 _ 换成空格，带默认值、运算、函数或多个值都不是单个 token。
const VARIABLE_SHORTHAND = /^[^\s]*?-\((--[A-Za-z0-9-]+)\)!?$/
// 可用变量简写引用的 token：基线与品牌层在根范围声明的自定义属性（与 check-brand-contrast 同一套 CSS 解析与范围分类）。
const TOKEN_FILES = ['packages/ui/src/styles/globals.css', 'apps/web/src/styles/brand.css']
// 字号与行高变量只能经字号角色类使用：text-(--fs-heading) 只取字号、不带行高，绕开了角色。
const FONT_VARIABLE = /^!?(?:text|leading)-\(--(?:fs|lh)-/

/**
 * 读取已声明的 token 变量：只认根范围（:root、.dark、:root[data-site] 及其深色，屏幕上总是生效）的声明，
 * 局部选择器、@media 等条件中的声明不算。基线文件读不到或解析失败时返回空集合，变量简写全部报错（失败关闭）。
 */
export function declaredTokens(root = ROOT) {
  const tokens = new Set()
  try {
    for (const [index, file] of TOKEN_FILES.entries()) {
      const path = join(root, file)
      if (index > 0 && !existsSync(path)) continue
      for (const rule of parseCss(readFileSync(path, 'utf8'), [], { path, root, file }).rules) {
        if (classifyContext(rule.context).kind !== 'apply') continue
        const selectors = splitTopLevel(rule.selector, ',').filter(Boolean)
        if (!selectors.every((selector) => classifySelector(selector).kind === 'scope')) continue
        for (const { name } of rule.decls) tokens.add(name)
      }
    }
  } catch {
    return new Set()
  }
  return tokens
}

// 任意值一律报错；变量简写只在括号里是一个已声明 token、且不是间距类或字号/行高变量时放行（间距须走 §3.4 档位）。
function arbitraryAllowed(token, tokens) {
  const utility = utilityOf(token)
  if (SPACING_VARIABLE.test(utility) || FONT_VARIABLE.test(utility)) return false
  const variable = utility.match(VARIABLE_SHORTHAND)?.[1]
  return Boolean(variable && tokens.has(variable))
}

function offScaleSpacing(token) {
  const match = utilityOf(token).match(SPACING_CLASS)
  return match && !SPACING_ALLOWED.has(match[1]) ? match[1] : null
}

// Tailwind 原生字号（可带 /行高 与 ! 重要性标记）；前缀在 utilityOf 中去掉。
const NATIVE_FONT_SIZE = /^!?text-(?:xs|sm|base|lg|xl|[2-9]xl)(?:\/[^\s!]+)?!?$/
const GLOBALS_CSS = 'packages/ui/src/styles/globals.css'
const TYPE_SCALE_DOC = 'docs/design-system.md §3.2'

// 图表色 token 只在 packages/ui/src/charts 中使用（不在扫描范围）；页面与插件里出现即报错，含 var()、变量简写与样式常量。
// 除 .tsx 外，同一范围的样式表（含品牌层 brand.css 覆盖图表色）与 .ts 常量也逐行检查（chartTokenFindings）。
const CHART_TOKEN = /--chart-[\w-]*/g

/** 样式表与 .ts 文件里的图表色：逐行找出 --chart-*，位置与 .tsx 扫描的结果同一格式 */
export function chartTokenFindings(text) {
  return text.split('\n').flatMap((line, index) =>
    [...line.matchAll(CHART_TOKEN)].map((match) => ({
      rule: 'chart-token',
      value: match[0],
      line: index + 1,
      column: match.index + 1,
    })),
  )
}

// 去掉变体前缀（md:、hover:、max-sm:、@chat-message:、[&:hover]:、supports-(--x): 等），方括号与圆括号内的冒号不算分隔。
function utilityOf(token) {
  let depth = 0
  let start = 0
  for (let index = 0; index < token.length; index++) {
    const char = token[index]
    if (char === '[' || char === '(') depth++
    else if (char === ']' || char === ')') depth = Math.max(0, depth - 1)
    else if (char === ':' && depth === 0) start = index + 1
  }
  return token.slice(start)
}

function nativeFontSizes(text) {
  return text.split(/\s+/).filter((token) => token && NATIVE_FONT_SIZE.test(utilityOf(token)))
}

/** 字号角色工具类，从基线 globals.css 的 @theme 映射读取，新增角色后提示自动更新。 */
export function fontRoleClasses(root = ROOT) {
  const path = join(root, GLOBALS_CSS)
  if (!existsSync(path)) return []
  const css = readFileSync(path, 'utf8')
  return [
    ...new Set(
      [...css.matchAll(/^\s*--text-([a-z][a-z0-9]*(?:-[a-z0-9]+)*):/gm)].map(
        ([, role]) => `text-${role}`,
      ),
    ),
  ]
}

/**
 * 违例说明。native-font-size 附上可用角色与对照表位置；off-scale-spacing 按 §3.4 给出允许的档位与相邻档（需传 value）。
 * @param {string} rule
 * @param {{ value?: string, root?: string, uiPackage?: string }} [options]
 */
export function ruleMessage(rule, { value, root = ROOT, uiPackage = '共享组件包' } = {}) {
  const message = RULES[rule]?.replace('共享组件包', uiPackage)
  if (rule === 'native-font-size') {
    const roles = fontRoleClasses(root)
    return `${message} ${roles.length ? roles.join(' / ') : '（未找到 globals.css）'}；原生字号 → 角色对照表见 ${TYPE_SCALE_DOC}。本规则扫描所有字符串，普通字符串里出现的字号类名也会报；确属误报时按文件登记 exceptions`
  }
  if (rule === 'arbitrary-class' && value !== undefined && FONT_VARIABLE.test(utilityOf(value))) {
    return `${message}；字号与行高请用字号角色类（如 text-heading、text-body，见 ${TYPE_SCALE_DOC}），不要用 --fs-* / --lh-* 变量简写`
  }
  const step = rule === 'off-scale-spacing' && value !== undefined ? offScaleSpacing(value) : null
  if (!step) return message
  const number = Number(step)
  const lower = SPACING_STEPS.filter((item) => item < number).at(-1)
  const upper = SPACING_STEPS.find((item) => item > number)
  const near = [lower, upper].filter((item) => item !== undefined).join(' 或 ')
  return `${message}：${SPACING_SCALE.join('、')}；${step} 不在阶梯内，按语境改用相邻档 ${near}（docs/design-system.md §3.4「档位外的数值怎么换」）`
}

/** 目录下要检查的文件：默认 .tsx；styleAndTs 时为 .ts（不含 .d.ts）与 .css。测试与生成文件都不算 */
function sourceFiles(dir, styleAndTs = false) {
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      return EXCLUDED_DIRS.has(entry.name) ? [] : sourceFiles(path, styleAndTs)
    }
    if (!entry.isFile() || /\.(?:test|spec|gen|generated)\.[a-z]+$/.test(entry.name)) return []
    return (styleAndTs ? /(?<!\.d)\.ts$|\.css$/ : /\.tsx$/).test(entry.name) ? [path] : []
  })
}

function findingsOfSource(source, checker, tokens) {
  const findings = []
  const classNodes = new Set()
  function add(node, rule, value) {
    const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source))
    findings.push({ rule, value, line: line + 1, column: character + 1 })
  }
  function isStringPart(node) {
    return (
      ts.isStringLiteral(node) ||
      node.kind === ts.SyntaxKind.NoSubstitutionTemplateLiteral ||
      node.kind === ts.SyntaxKind.TemplateHead ||
      node.kind === ts.SyntaxKind.TemplateMiddle ||
      node.kind === ts.SyntaxKind.TemplateTail
    )
  }
  function scanClass(node) {
    if (classNodes.has(node)) return
    classNodes.add(node)
    if (isStringPart(node)) {
      for (const match of node.text.matchAll(ARBITRARY_CLASS)) {
        if (!arbitraryAllowed(match[0], tokens)) add(node, 'arbitrary-class', match[0])
      }
    }
    if (ts.isIdentifier(node)) {
      const declaration = checker.getSymbolAtLocation(node)?.valueDeclaration?.resolve()
      if (
        declaration &&
        ts.isVariableDeclaration(declaration) &&
        declaration.initializer &&
        declaration.getSourceFile().fileName === source.fileName
      ) {
        scanClass(declaration.initializer)
      }
    }
    node.forEachChild(scanClass)
  }
  function visit(node) {
    if (isStringPart(node)) {
      for (const match of node.text.matchAll(COLOR)) add(node, 'color-literal', match[0])
      for (const match of node.text.matchAll(CHART_TOKEN)) add(node, 'chart-token', match[0])
      // 与颜色一样扫描全部字符串片段，覆盖 className、cn()、cva() 参数、模板字符串与样式常量中的类名。
      for (const value of nativeFontSizes(node.text)) add(node, 'native-font-size', value)
      for (const token of node.text.split(/\s+/)) {
        if (offScaleSpacing(token)) add(node, 'off-scale-spacing', token)
      }
    }
    if (ts.isJsxAttribute(node) && node.name.text === 'className') scanClass(node)
    if (
      (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
      ts.isIdentifier(node.tagName) &&
      node.tagName.text === 'select'
    ) {
      add(node, 'native-select', '<select>')
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression
      if (
        ts.isIdentifier(callee) &&
        ['confirm', 'alert'].includes(callee.text) &&
        !checker.getSymbolAtLocation(callee)
      ) {
        add(node, 'browser-dialog', callee.text)
      } else if (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) {
        const target = callee.expression
        const name = ts.isPropertyAccessExpression(callee)
          ? callee.name.text
          : callee.argumentExpression.text
        if (
          ts.isIdentifier(target) &&
          ['window', 'globalThis', 'self'].includes(target.text) &&
          !checker.getSymbolAtLocation(target)?.declarations.length &&
          ['confirm', 'alert'].includes(name) &&
          (ts.isPropertyAccessExpression(callee) || isStringPart(callee.argumentExpression))
        ) {
          add(node, 'browser-dialog', `${target.text}.${name}`)
        }
      }
    }
    node.forEachChild(visit)
  }
  visit(source)
  return findings
}

// 与 check-deps 一样使用 TS 7 native parser，批量解析且不加载依赖。
function scanSources(files, tokens) {
  if (Object.keys(files).length === 0) return []
  const config = '/check-ui/tsconfig.json'
  const api = new API({
    cwd: '/check-ui',
    fs: createVirtualFileSystem({
      [config]: JSON.stringify({
        compilerOptions: { noLib: true, noResolve: true, jsx: 'preserve' },
        files: Object.keys(files),
      }),
      ...files,
    }),
  })
  try {
    const snapshot = api.updateSnapshot({ openProjects: [config] })
    try {
      const { program, checker } = snapshot.getProject(config)
      return Object.keys(files).flatMap((file) =>
        findingsOfSource(program.getSourceFile(file), checker, tokens).map((finding) => ({
          file,
          ...finding,
        })),
      )
    } finally {
      snapshot.dispose()
    }
  } finally {
    api.close()
  }
}

export function findingsOf(text, file = 'source.tsx', { tokens = new Set() } = {}) {
  return scanSources({ [resolve('/check-ui', file)]: text }, tokens)
}

const TEMPLATE_LIST = 'check-ui.allow.json'
const LOCAL_LIST = 'check-ui.allow.local.json'
const BASELINE = 'check-ui.pending-baseline.json'
const PRUNE_HINT = '请运行 node scripts/check-ui.mjs --prune-pending'

export function isTemplateRepo(root = ROOT) {
  return TEMPLATE_MARKERS.some((file) => existsSync(join(root, file)))
}

// 模板仓库即使误提交了 .template-base.json 也按模板处理，基线检查不能被绕过。
function isDerived(root) {
  return !isTemplateRepo(root) && existsSync(join(root, '.template-base.json'))
}

function templateBaseViolations(root) {
  if (!isTemplateRepo(root) || !existsSync(join(root, '.template-base.json'))) return []
  return [
    {
      file: '.template-base.json',
      line: 1,
      column: 1,
      rule: 'template-base',
      value:
        '模板仓库中不应存在 .template-base.json（它只属于生成的衍生项目，会让检查误入衍生模式）；请删除该文件',
    },
  ]
}

function parseVersion(version) {
  const match =
    typeof version === 'string' &&
    version.match(
      /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/,
    )
  if (!match) return null
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    pre: match[4] ? match[4].split('.') : [],
  }
}

// semver §11：数字标识按数值比较，且低于字母数字标识；字母数字按 ASCII 比较；前缀相同时标识少的在前。
function comparePrerelease(a, b) {
  if (a.length === 0 || b.length === 0) return (a.length === 0) - (b.length === 0)
  for (let index = 0; index < Math.min(a.length, b.length); index++) {
    const [x, y] = [a[index], b[index]]
    if (x === y) continue
    const [xNumeric, yNumeric] = [/^\d+$/.test(x), /^\d+$/.test(y)]
    if (xNumeric && yNumeric) return Number(x) - Number(y)
    if (xNumeric !== yNumeric) return xNumeric ? -1 : 1
    return x < y ? -1 : 1
  }
  return a.length - b.length
}

// 按 semver 判断 left 是否早于 right（预发布早于同号正式版，0.12.0-rc.1 早于 0.12.0-rc.2）；无法解析时返回 null。
export function versionBefore(left, right) {
  const a = parseVersion(left)
  const b = parseVersion(right)
  if (!a || !b) return null
  for (let index = 0; index < a.core.length; index++) {
    if (a.core[index] !== b.core[index]) return a.core[index] < b.core[index]
  }
  return comparePrerelease(a.pre, b.pre) < 0
}

function readJson(root, name, fallback) {
  const path = join(root, 'scripts', name)
  if (fallback !== undefined && !existsSync(path)) return fallback
  return JSON.parse(readFileSync(path, 'utf8'))
}

function writeJson(root, name, value) {
  writeFileSync(join(root, 'scripts', name), `${JSON.stringify(value, null, 2)}\n`)
}

// 文件键按字典序写回，分批替换的 PR 冲突时取 main 版本再 prune 即得相同结果。
function sortedFiles(group) {
  return Object.fromEntries(Object.entries(group).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
}

function readAllowList(root, name, optional = false) {
  const config = readJson(root, name, optional ? null : undefined)
  if (!config) return { config: null, entries: [] }
  const entries = []
  for (const group of ['exceptions', 'pendingReplacement']) {
    for (const [file, allowances] of Object.entries(config[group] ?? {})) {
      if (file.startsWith('/') || file.includes('\\') || file.split('/').includes('..')) {
        throw new Error(`${name}：例外必须使用仓库相对文件路径：${file}`)
      }
      for (const entry of allowances) {
        if (
          !Object.hasOwn(RULES, entry.rule) ||
          typeof entry.reason !== 'string' ||
          !entry.reason.trim() ||
          (group === 'pendingReplacement' &&
            (typeof entry.value !== 'string' || !Number.isInteger(entry.count) || entry.count < 1))
        ) {
          throw new Error(`${name}：${file} 的 ${group} 登记缺少有效规则、原因或待替换值/数量`)
        }
        entries.push({ list: name, group, file, entry, remaining: entry.count ?? Infinity })
      }
    }
  }
  return { config, entries }
}

// 基线按「文件 → 规则 → 原值 → 数量」冻结新规则引入时的存量，模板仓库中只减不增。
function readBaseline(root) {
  const baseline = readJson(root, BASELINE, { files: {} })
  for (const [file, rules] of Object.entries(baseline.files ?? {})) {
    for (const [rule, values] of Object.entries(rules)) {
      if (
        !Object.hasOwn(RULES, rule) ||
        Object.values(values).some((count) => !Number.isInteger(count) || count < 1)
      ) {
        throw new Error(`${BASELINE}：${file} 的 ${rule} 基线规则或数量无效`)
      }
    }
  }
  baseline.files ??= {}
  return baseline
}

function tripleKey(file, rule, value) {
  return JSON.stringify([file, rule, value])
}

function baselineViolations(baseline, entries) {
  const pending = new Map()
  for (const { group, file, entry } of entries) {
    if (group !== 'pendingReplacement') continue
    const key = tripleKey(file, entry.rule, entry.value)
    pending.set(key, (pending.get(key) ?? 0) + entry.count)
  }
  const violations = []
  for (const [key, count] of pending) {
    const [file, rule, value] = JSON.parse(key)
    const frozen = baseline.files[file]?.[rule]?.[value] ?? 0
    if (count > frozen) {
      violations.push({
        file,
        line: 1,
        column: 1,
        rule: 'pending-baseline',
        value: `[${rule}] ${value} 登记 ${count} 处，超出存量基线 ${frozen} 处；新违例应直接修复，基线只减不增（docs/design-system.md §9.4）`,
      })
    }
  }
  for (const [file, rules] of Object.entries(baseline.files)) {
    for (const [rule, values] of Object.entries(rules)) {
      for (const [value, frozen] of Object.entries(values)) {
        const count = pending.get(tripleKey(file, rule, value)) ?? 0
        if (frozen > count) {
          violations.push({
            file,
            line: 1,
            column: 1,
            rule: 'pending-stale',
            value: `[${rule}] ${value} 基线 ${frozen} 处，待替换登记只有 ${count} 处，${PRUNE_HINT} 收紧基线`,
          })
        }
      }
    }
  }
  return violations
}

/** 检查范围内的文件；styleAndTs 时取同一范围的 .ts 与 .css（只查图表色） */
function scannedFiles(root, styleAndTs = false) {
  const files = []
  for (const parent of ['apps', 'plugins']) {
    const dir = join(root, parent)
    if (!existsSync(dir)) continue
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      // 插件页面属于模板 UI，路由目录与 src 一起受同一套规范约束。
      for (const sub of parent === 'apps' ? ['src'] : ['src', 'routes']) {
        files.push(...sourceFiles(join(dir, entry.name, sub), styleAndTs))
      }
    }
  }
  files.push(...sourceFiles(join(root, 'packages/ui/src/project'), styleAndTs))
  return files
}

function projectDirectoryViolations(root) {
  if (isDerived(root)) return []
  const dir = 'packages/ui/src/project'
  const expected = { '.gitkeep': '', 'index.ts': PROJECT_INDEX }
  const path = join(root, dir)
  const entries = existsSync(path) ? readdirSync(path, { withFileTypes: true }) : []
  const changed = new Set(
    entries
      .filter((entry) => !entry.isFile() || !Object.hasOwn(expected, entry.name))
      .map((entry) => entry.name),
  )
  for (const [file, contents] of Object.entries(expected)) {
    const entry = entries.find((entry) => entry.name === file)
    if (!entry?.isFile() || readFileSync(join(path, file), 'utf8') !== contents) changed.add(file)
  }
  return [...changed].sort().map((file) => ({
    file: `${dir}/${file}`,
    line: 1,
    column: 1,
    rule: 'project-directory',
    value:
      '模板的项目组件目录只能保留空 .gitkeep 与固定的 index.ts 占位内容；项目组件由衍生项目维护',
  }))
}

function evaluate(root) {
  const derived = isDerived(root)
  const template = readAllowList(root, TEMPLATE_LIST)
  const local = readAllowList(root, LOCAL_LIST, true)
  const allowances = [...template.entries, ...local.entries]
  const files = scannedFiles(root)
  const styleAndTs = scannedFiles(root, true)
  const findings = [
    ...scanSources(
      Object.fromEntries(files.map((file) => [file, readFileSync(file, 'utf8')])),
      declaredTokens(root),
    ),
    ...styleAndTs.flatMap((file) =>
      chartTokenFindings(readFileSync(file, 'utf8')).map((finding) => ({ ...finding, file })),
    ),
  ].map((finding) => ({ ...finding, file: relative(root, finding.file).split(sep).join('/') }))
  const unmatched = findings.filter((finding) => {
    const allowance = allowances.find(
      ({ file, entry, remaining }) =>
        file === finding.file &&
        entry.rule === finding.rule &&
        (entry.value === undefined || entry.value === finding.value) &&
        remaining > 0,
    )
    if (!allowance) return true
    allowance.remaining--
    return false
  })
  return { derived, template, local, allowances, files, findings, unmatched }
}

function staleMessage(root, { list, file, entry, remaining }) {
  const prefix = `${list} 登记的 [${entry.rule}] ${entry.value}`
  return existsSync(join(root, file))
    ? `${prefix} 已替换 ${remaining} 处（登记 ${entry.count} 处），${PRUNE_HINT}`
    : `${prefix} 指向的文件不存在，${PRUNE_HINT}`
}

export function checkUi(root = ROOT) {
  const state = evaluate(root)
  const { derived, allowances } = state
  const violations = []
  const warnings = []
  for (const allowance of allowances) {
    if (allowance.group !== 'pendingReplacement' || allowance.remaining === 0) continue
    const finding = {
      file: allowance.file,
      line: 1,
      column: 1,
      rule: 'pending-stale',
      value: staleMessage(root, allowance),
    }
    // 衍生项目可能改过模板页面，模板清单的失效登记只提示，项目清单照常报错。
    if (derived && allowance.list === TEMPLATE_LIST) warnings.push(finding)
    else violations.push(finding)
  }
  if (!derived) violations.push(...baselineViolations(readBaseline(root), allowances))
  return {
    files: state.files.length,
    findings: state.findings,
    warnings,
    violations: [
      ...state.unmatched,
      ...violations,
      ...componentLockViolations(root),
      ...projectDirectoryViolations(root),
      ...templateBaseViolations(root),
    ],
  }
}

function prunedGroup(group, allowances, list) {
  const kept = {}
  for (const [file, entries] of Object.entries(group ?? {})) {
    const next = entries.flatMap((entry) => {
      const allowance = allowances.find((item) => item.list === list && item.entry === entry)
      const used = entry.count - allowance.remaining
      return used > 0 ? [{ ...entry, count: used }] : []
    })
    if (next.length > 0) kept[file] = next
  }
  return sortedFiles(kept)
}

// 待替换登记按实际匹配数计，失效部分不计入。
function usedPending(allowances) {
  return allowances
    .filter(({ group }) => group === 'pendingReplacement')
    .map(({ group, file, entry, remaining }) => ({
      group,
      file,
      entry: { rule: entry.rule, value: entry.value, count: entry.count - remaining },
    }))
    .filter(({ entry }) => entry.count > 0)
}

function baselineOf(allowances) {
  const files = {}
  for (const { group, file, entry } of allowances) {
    if (group !== 'pendingReplacement') continue
    files[file] ??= {}
    files[file][entry.rule] ??= {}
    files[file][entry.rule][entry.value] = (files[file][entry.rule][entry.value] ?? 0) + entry.count
  }
  return files
}

/**
 * 按实际匹配数收紧待替换登记。模板仓库同时收紧模板清单、项目清单与基线；
 * 衍生项目只改项目自有清单（模板清单随同步更新）。
 */
export function prunePending(root = ROOT) {
  const state = evaluate(root)
  const lists = [[LOCAL_LIST, state.local.config]]
  if (!state.derived) lists.unshift([TEMPLATE_LIST, state.template.config])
  const changed = []
  for (const [name, config] of lists) {
    if (!config) continue
    const next = {
      ...config,
      pendingReplacement: prunedGroup(config.pendingReplacement, state.allowances, name),
    }
    if (JSON.stringify(next) !== JSON.stringify(config)) {
      writeJson(root, name, next)
      changed.push(name)
    }
  }
  if (!state.derived) {
    const baseline = readBaseline(root)
    const pending = baselineOf(usedPending(state.allowances))
    const files = {}
    for (const [file, rules] of Object.entries(baseline.files)) {
      for (const [rule, values] of Object.entries(rules)) {
        for (const [value, frozen] of Object.entries(values)) {
          const count = Math.min(frozen, pending[file]?.[rule]?.[value] ?? 0)
          if (count === 0) continue
          files[file] ??= {}
          files[file][rule] ??= {}
          files[file][rule][value] = count
        }
      }
    }
    const next = { ...baseline, files: sortedFiles(files) }
    if (JSON.stringify(next) !== JSON.stringify(baseline)) {
      writeJson(root, BASELINE, next)
      changed.push(BASELINE)
    }
  }
  return changed
}

function counted(findings) {
  const groups = new Map()
  for (const { file, rule, value } of findings) {
    const key = tripleKey(file, rule, value)
    groups.set(key, (groups.get(key) ?? 0) + 1)
  }
  return [...groups].map(([key, count]) => {
    const [file, rule, value] = JSON.parse(key)
    return { file, rule, value, count }
  })
}

function addPending(config, items, reason) {
  config.pendingReplacement ??= {}
  for (const { file, rule, value, count } of items) {
    config.pendingReplacement[file] ??= []
    const entries = config.pendingReplacement[file]
    const existing = entries.find((entry) => entry.rule === rule && entry.value === value)
    if (existing) existing.count += count
    else entries.push({ rule, value, count, reason: reason(rule) })
  }
  config.pendingReplacement = sortedFiles(config.pendingReplacement)
}

function assertRules(rules) {
  if (rules.length === 0) throw new Error('请至少指定一条规则')
  for (const rule of rules) {
    if (!Object.hasOwn(RULES, rule)) {
      throw new Error(`未知规则 ${rule}，可用规则：${Object.keys(RULES).join('、')}`)
    }
  }
}

/**
 * 模板仓库：把指定规则当前的全部存量（正式例外除外）冻结为基线，并补齐模板清单的待替换登记。
 * 放宽基线须同时修改 check-ui.test.mjs 中的总数常量，并经使用者同意。
 */
export function snapshotBaseline(rules, root = ROOT) {
  assertRules(rules)
  if (isDerived(root)) {
    throw new Error('--snapshot-baseline 只在模板仓库中使用；衍生项目请使用 --write-pending')
  }
  const state = evaluate(root)
  const selected = new Set(rules)
  const missing = counted(state.unmatched.filter(({ rule }) => selected.has(rule)))
  const covered = [
    ...usedPending(state.allowances).filter(({ entry }) => selected.has(entry.rule)),
    ...missing.map(({ file, rule, value, count }) => ({
      group: 'pendingReplacement',
      file,
      entry: { rule, value, count },
    })),
  ]
  const config = state.template.config
  addPending(
    config,
    missing,
    (rule) => `规则 ${rule} 冻结基线时的存量，待替换（--snapshot-baseline 登记）。`,
  )
  writeJson(root, TEMPLATE_LIST, config)
  const baseline = readBaseline(root)
  const files = structuredClone(baseline.files)
  for (const rulesOfFile of Object.values(files)) for (const rule of rules) delete rulesOfFile[rule]
  for (const [file, rulesOfFile] of Object.entries(baselineOf(covered))) {
    files[file] = { ...files[file], ...rulesOfFile }
  }
  for (const [file, rulesOfFile] of Object.entries(files)) {
    if (Object.keys(rulesOfFile).length === 0) delete files[file]
  }
  writeJson(root, BASELINE, {
    description:
      baseline.description ??
      '待替换存量基线：按文件 → 规则 → 原值 → 数量冻结新规则引入时的存量。模板仓库中 check-ui.allow.json 的 pendingReplacement 不得超出本基线；只减不增，放宽须使用者同意（docs/design-system.md §9.4）。',
    files: sortedFiles(files),
  })
  return missing.reduce((total, { count }) => total + count, 0)
}

/** 衍生项目：把指定规则当前未登记的违例写入项目自有清单。 */
export function writePending(rules, root = ROOT, { since = RULE_SINCE } = {}) {
  assertRules(rules)
  if (!isDerived(root)) {
    throw new Error(
      '--write-pending 只在衍生项目（存在 .template-base.json）中使用；模板仓库的存量须经 --snapshot-baseline 登记基线（docs/design-system.md §9.4）',
    )
  }
  const { version } = JSON.parse(readFileSync(join(root, '.template-base.json'), 'utf8'))
  // 只登记本次同步新引入的规则：基准记录在同步验证通过后才更新，同步期间仍是旧版本。
  for (const rule of rules) {
    if (!since[rule] || versionBefore(version, since[rule]) !== true) {
      throw new Error(
        `规则 ${rule} 不是本次同步新引入的规则（引入版本 ${since[rule] ?? '早于基准记录'}，当前基准 ${version ?? '未知'}）：项目中的违例应直接修复，确需保留的按文件登记 exceptions（docs/design-system.md §9.4）`,
      )
    }
  }
  const state = evaluate(root)
  const selected = new Set(rules)
  const missing = counted(state.unmatched.filter(({ rule }) => selected.has(rule)))
  const config = state.local.config ?? { exceptions: {}, pendingReplacement: {} }
  addPending(config, missing, () => `模板 ${version} 之后新规则的存量，同步时登记。`)
  writeJson(root, LOCAL_LIST, config)
  return missing.reduce((total, { count }) => total + count, 0)
}

function rulesAfter(args, flag) {
  const index = args.indexOf(flag)
  return args.slice(index + 1).filter((arg) => !arg.startsWith('--'))
}

if (isMain(import.meta.url)) {
  const args = process.argv.slice(2)
  try {
    if (args.includes('--prune-pending')) {
      const changed = prunePending()
      console.log(
        changed.length ? `已收紧：${changed.join('、')}` : '待替换登记已与实际一致，无需收紧',
      )
    } else if (args.includes('--snapshot-baseline')) {
      const added = snapshotBaseline(rulesAfter(args, '--snapshot-baseline'))
      console.log(
        `已写入 ${BASELINE}，新登记待替换 ${added} 处；请同步更新 check-ui.test.mjs 的基线总数常量`,
      )
    } else if (args.includes('--write-pending')) {
      const added = writePending(rulesAfter(args, '--write-pending'))
      console.log(`已写入 scripts/${LOCAL_LIST}，新登记待替换 ${added} 处`)
    } else {
      const uiPackage = JSON.parse(
        readFileSync(join(ROOT, 'packages/ui/package.json'), 'utf8'),
      ).name
      const result = checkUi()
      const print = (log, { file, line, column, rule, value }) => {
        const message = ruleMessage(rule, { value, root: ROOT, uiPackage })
        log(`  - ${file}:${line}:${column} [${rule}] ${value}${message ? `：${message}` : ''}`)
      }
      if (result.warnings.length > 0) {
        console.warn(`模板清单中有 ${result.warnings.length} 条登记在本项目已失效（仅提示）：`)
        for (const warning of result.warnings) print(console.warn, warning)
      }
      if (result.violations.length > 0) {
        console.error(`UI 规范检查失败（${result.violations.length} 处）：`)
        for (const violation of result.violations) print(console.error, violation)
        process.exitCode = 1
      } else {
        console.log(
          `UI 规范检查通过：${result.files} 个文件，已登记 ${result.findings.length} 处例外/待替换`,
        )
      }
    }
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}

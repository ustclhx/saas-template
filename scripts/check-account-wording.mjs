#!/usr/bin/env node
// 普通用户看到的文字里，数据归属的那个单位只叫「账户」（英文 account），不再出现「工作区」「工作空间」「空间」和 workspace。
// 用词约定见 docs/design-system.md §6.6。代码命名、文案键名、路由、数据库与后台文字不受影响，也不在检查范围内。
//
// 查哪里：
// 1. 站点文案：apps/web/messages/<语言>/、plugins/<id>/messages/<语言>/（占位符 {workspace} 这类参数名不算文字）；
// 2. 邮件：packages/email/src；首页内容配置：template.config.ts；
// 3. 产品文档与法律页：apps/web/content/{docs,legal}。
//    博客与指南正文不查：各站文章多，这些词常有别的意思（「书房空间布局」），误报大于收益，由写文章的人对照 §6.6；
// 4. 没进文案文件的文字：apps/web/src、plugins/<id>/{src,routes} 与会把报错返回给用户的业务包里的字符串和 JSX 文字。
//    后台代码、测试、SQL、new Error 与日志（只给开发者看）不查。
//
// 合理例外登记在 check-account-wording.allow.json（文件、原文、原因）：词义不是这个单位，或只给管理员看。
// 衍生项目：自己写的文案按报错里的用词改；「空间」「workspace」在本项目确实是别的意思时，在例外清单里登记原因。
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as ts from 'typescript/unstable/ast'
import { parseFiles } from './check-deps.mjs'
import { isMain } from './lib/is-main.mjs'

const ALLOW = 'scripts/check-account-wording.allow.json'
/** 与「账户」无关的固定说法 */
const UNRELATED = /(?:存储|储存|磁盘|命名)空间|(?:儲存|磁碟|命名)空間/g
const CJK_TERMS = /工作区|工作區|工作空间|工作空間|空间|空間/
/** 网址与站内路径不随叫法变 */
const ADDRESS = /(?<![\w\u3400-\u9fff])(?:https?:\/)?(?:\/[\w$:{}.~%-]+)+/g
const EN_TERM = /\bworkspaces?\b/i

const ADVICE =
  '改成「账户」（英文 account）：个人账户 / 团队账户（personal account / team account），当前账户的设置叫「账户设置」（Account settings），' +
  '登录者本人那页叫「个人资料与安全」（Profile & security），登录身份叫「账号」、删除时写「登录账号」（user account）。' +
  `这个词在这里是别的意思，或只给管理员看时，在 ${ALLOW} 登记文件、原文和原因`

/** 文字里的旧叫法；没有时返回 undefined。placeholders：去掉 {workspace} 这类占位符再查 */
export function oldTerm(text, { placeholders = false } = {}) {
  const prose = (placeholders ? text.replace(/\{[^{}]*\}/g, ' ') : text)
    .replace(ADDRESS, ' ')
    .replace(UNRELATED, '')
  return CJK_TERMS.exec(prose)?.[0] ?? EN_TERM.exec(prose)?.[0]
}

function walk(dir, out = []) {
  if (!existsSync(dir)) return out
  for (const name of readdirSync(dir).sort()) {
    if (['node_modules', 'paraglide', 'paraglide-admin', 'dist', '.output'].includes(name)) continue
    const path = join(dir, name)
    if (statSync(path).isDirectory()) walk(path, out)
    else out.push(path)
  }
  return out
}

function subdirs(dir) {
  return existsSync(dir)
    ? readdirSync(dir).filter((name) => statSync(join(dir, name)).isDirectory())
    : []
}

/** 文案 JSON 里的全部文字（含按单复数分支的嵌套写法），键名不算 */
function* messageTexts(value, key = '') {
  if (typeof value === 'string') {
    yield { key, text: value }
    return
  }
  if (!value || typeof value !== 'object') return
  for (const [name, child] of Object.entries(value))
    if (name !== '$schema' && name !== 'declarations' && name !== 'selectors')
      yield* messageTexts(child, key || name)
}

/** 后台代码与测试：文件名或目录带 admin，或是测试 */
const SKIPPED_SOURCE =
  /(?:^|\/)admin(?:\/|[-.])|\/admin-|^plugins\/admin-mcp\/|\.test\.[cm]?tsx?$|\.gen\.ts$|\.d\.ts$/
/** 会把报错文字返回给用户的业务包；db、config、platform、evals 只给管理员或开发者看 */
const SOURCE_PACKAGES = [
  'ai',
  'auth',
  'billing',
  'credits',
  'email',
  'entitlements',
  'storage',
  'ui',
]
const INTERNAL_CALL = /(?:^|\.)(?:Error|TypeError|RangeError)$|^(?:log|logger|console)\./
/** 直接显示给用户的属性：单个词也算文字（其余英文字符串要有空格才当作一句话，避免误伤标识符） */
const VISIBLE_ATTRIBUTE =
  /^(?:label|title|alt|placeholder|description|aria-label|aria-description)$/

/** 比较两边是标识，不是给人看的文字 */
const COMPARISON = new Set([
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
])
/** 结果会成为整个表达式的值，文字沿用外层是否可见的判断 */
const PASS_THROUGH = [
  ts.isJsxExpression,
  ts.isParenthesizedExpression,
  ts.isAsExpression,
  ts.isSatisfiesExpression,
  ts.isNonNullExpression,
  ts.isTemplateExpression,
  ts.isTemplateSpan,
]

/**
 * 源码里可能显示给用户的文字：字符串、模板字符串的固定部分、JSX 文字。
 * visible 表示所在位置直接显示给用户（JSX 内容、可见属性），一路传进花括号、三元、`&&`、`??`、拼接与模板，
 * 这些位置单个词也算文字；其余位置要像一句话（有空格）才算。对象的键、下标、比较值与 class 名是代码标识，不算。
 */
export function sourceTexts(source) {
  const found = []
  const add = (node, text, visible) => {
    if (!visible && !/\s/.test(text.trim()) && !CJK_TERMS.test(text)) return
    const { line } = source.getLineAndCharacterOfPosition(node.getStart(source))
    found.push({ line: line + 1, text: text.replace(/\s+/g, ' ').trim() })
  }
  const visit = (node, visible) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isLiteralTypeNode(node))
      return
    // SQL 等带标签的模板、只给开发者看的异常与日志、对象的计算键
    if (ts.isTaggedTemplateExpression(node) || ts.isComputedPropertyName(node)) return
    if (
      (ts.isNewExpression(node) || ts.isCallExpression(node)) &&
      INTERNAL_CALL.test(node.expression.getText(source))
    )
      return
    if (ts.isJsxText(node)) add(node, node.text, true)
    else if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
      add(node, node.text, visible)
    else if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node))
      add(node, node.text, visible)
    else if (ts.isJsxAttribute(node) || ts.isPropertyAssignment(node)) {
      // 键可以带引号（'title': …）；计算键不是文字，只看值
      const name = ts.isComputedPropertyName(node.name)
        ? ''
        : (node.name.text ?? node.name.getText(source))
      if (node.initializer && name !== 'className')
        visit(node.initializer, VISIBLE_ATTRIBUTE.test(name))
    } else if (ts.isElementAccessExpression(node)) visit(node.expression, false)
    else if (ts.isConditionalExpression(node)) {
      visit(node.condition, false)
      visit(node.whenTrue, visible)
      visit(node.whenFalse, visible)
    } else if (ts.isBinaryExpression(node)) {
      const operator = node.operatorToken.kind
      if (COMPARISON.has(operator)) {
        for (const side of [node.left, node.right])
          if (!ts.isStringLiteral(side) && !ts.isNoSubstitutionTemplateLiteral(side))
            visit(side, false)
        return
      }
      // `a && b` 显示的是 b
      visit(node.left, visible && operator !== ts.SyntaxKind.AmpersandAmpersandToken)
      visit(node.right, visible)
    } else if (ts.isArrowFunction(node) && !ts.isBlock(node.body)) {
      for (const parameter of node.parameters) visit(parameter, false)
      visit(node.body, visible)
    } else {
      const inner = visible && PASS_THROUGH.some((is) => is(node))
      // JSX 内容里的 {…} 本身就是显示位置；属性值由上面的属性名决定
      const child = inner || (ts.isJsxExpression(node) && !ts.isJsxAttribute(node.parent))
      node.forEachChild((next) => visit(next, child))
    }
  }
  visit(source, false)
  return found
}

/** 文档里反引号标注的代码标识（workspace_id、`workspace`、路径、请求头）；`Workspace` 这类界面文字照查 */
const CODE_SPAN = /`(?=[^`]*[a-z])[^`\sA-Z\u3400-\u9fff]+`/g

/** 全部旧叫法：{ file, line?, key?, text, term } */
export function findOldWording(root) {
  const problems = []
  const rel = (path) => relative(root, path).split(sep).join('/')
  const plugins = subdirs(join(root, 'plugins'))

  for (const dir of [
    join(root, 'apps/web/messages'),
    ...plugins.map((id) => join(root, 'plugins', id, 'messages')),
  ])
    for (const path of walk(dir).filter((file) => file.endsWith('.json')))
      for (const { key, text } of messageTexts(JSON.parse(readFileSync(path, 'utf8')))) {
        const term = oldTerm(text, { placeholders: true })
        if (term) problems.push({ file: rel(path), key, text, term })
      }

  for (const dir of ['docs', 'legal'])
    for (const path of walk(join(root, 'apps/web/content', dir)).filter((file) =>
      /\.mdx?$/.test(file),
    ))
      readFileSync(path, 'utf8')
        .split('\n')
        .forEach((text, index) => {
          const term = oldTerm(text.replace(CODE_SPAN, ' '))
          if (term) problems.push({ file: rel(path), line: index + 1, text: text.trim(), term })
        })

  const sources = [
    join(root, 'template.config.ts'),
    ...walk(join(root, 'apps/web/src')),
    ...plugins.flatMap((id) =>
      ['src', 'routes'].flatMap((dir) => walk(join(root, 'plugins', id, dir))),
    ),
    ...SOURCE_PACKAGES.flatMap((name) => walk(join(root, 'packages', name, 'src'))),
  ]
    .filter((path) => existsSync(path) && /\.tsx?$/.test(path) && !SKIPPED_SOURCE.test(rel(path)))
    .filter((path) => oldTerm(readFileSync(path, 'utf8')))
  const parsed = parseFiles(
    Object.fromEntries(sources.map((path) => [rel(path), readFileSync(path, 'utf8')])),
    sourceTexts,
  )
  for (const [file, texts] of parsed)
    for (const { line, text } of texts) {
      const term = oldTerm(text)
      if (term) problems.push({ file, line, text, term })
    }
  return problems
}

/** 去掉已登记的例外（文件与原文都一致） */
export function withoutAllowed(problems, entries) {
  return problems.filter(
    (problem) =>
      !entries.some((entry) => entry.file === problem.file && entry.text === problem.text),
  )
}

export function readAllow(root) {
  const path = join(root, ALLOW)
  if (!existsSync(path)) return []
  const { entries } = JSON.parse(readFileSync(path, 'utf8'))
  for (const entry of entries)
    if (!entry.file || !entry.text || !entry.reason)
      throw new Error(`${ALLOW}: 每条例外都要写明 file、text 与 reason：${JSON.stringify(entry)}`)
  return entries
}

if (isMain(import.meta.url)) {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const problems = withoutAllowed(findOldWording(root), readAllow(root))
  if (problems.length) {
    console.error(`[check-account-wording] ${problems.length} 处用户能看到的文字还在用旧叫法：`)
    for (const { file, line, key, text, term } of problems)
      console.error(
        `  - ${file}${line ? `:${line}` : ''}${key ? ` ${key}` : ''}：「${term}」${text}`,
      )
    console.error(`  ${ADVICE}。`)
    process.exit(1)
  }
  console.log('[check-account-wording] 通过')
}

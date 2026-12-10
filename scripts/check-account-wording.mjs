#!/usr/bin/env node
// 普通用户看到的文字里，数据归属的那个单位只叫「账户」（英文 account），不再出现「工作区」「工作空间」「空间」和 workspace。
// 用词约定见 docs/design-system.md §6.6。代码命名、文案键名、路由、数据库与后台文字不受影响，也不在检查范围内。
//
// 查哪里：
// 1. 站点文案：apps/web/messages/<语言>/、plugins/<id>/messages/<语言>/（占位符 {workspace} 这类参数名不算文字）；
// 2. 邮件：packages/email/src；首页内容配置：template.config.ts；
// 3. 产品文档与法律页：apps/web/content/{docs,legal}（博客与指南是文章，误报多，不查）；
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
const EN_TERM = /\bworkspaces?\b/i

const ADVICE =
  '改成「账户」（英文 account）：个人账户 / 团队账户（personal account / team account），当前账户的设置叫「账户设置」（Account settings），' +
  '登录者本人那页叫「个人资料与安全」（Profile & security），登录身份叫「账号」、删除时写「登录账号」（user account）。' +
  `这个词在这里是别的意思，或只给管理员看时，在 ${ALLOW} 登记文件、原文和原因`

/** 文字里的旧叫法；没有时返回 undefined。placeholders：去掉 {workspace} 这类占位符再查 */
export function oldTerm(text, { placeholders = false } = {}) {
  const prose = (placeholders ? text.replace(/\{[^{}]*\}/g, ' ') : text).replace(UNRELATED, '')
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

/** 源码里可能显示给用户的文字：字符串、模板字符串的固定部分、JSX 文字 */
export function sourceTexts(source) {
  const found = []
  const add = (node, text, visible) => {
    if (!visible && !/\s/.test(text.trim()) && !CJK_TERMS.test(text)) return
    const { line } = source.getLineAndCharacterOfPosition(node.getStart(source))
    found.push({ line: line + 1, text: text.replace(/\s+/g, ' ').trim() })
  }
  const visit = (node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isLiteralTypeNode(node))
      return
    // SQL 等带标签的模板、只给开发者看的异常与日志
    if (ts.isTaggedTemplateExpression(node)) return
    if (
      (ts.isNewExpression(node) || ts.isCallExpression(node)) &&
      INTERNAL_CALL.test(node.expression.getText(source))
    )
      return
    if (ts.isJsxText(node)) add(node, node.text, true)
    else if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      const parent = node.parent
      const name =
        parent && (ts.isJsxAttribute(parent) || ts.isPropertyAssignment(parent))
          ? parent.name
          : undefined
      const attribute = name?.getText(source)
      // 对象的键、class 名不是文字
      if (name !== node && attribute !== 'className')
        add(node, node.text, attribute !== undefined && VISIBLE_ATTRIBUTE.test(attribute))
    } else if (ts.isTemplateExpression(node))
      for (const part of [node.head, ...node.templateSpans.map((span) => span.literal)])
        add(part, part.text, false)
    node.forEachChild(visit)
  }
  visit(source)
  return found
}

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
          const term = oldTerm(text)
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

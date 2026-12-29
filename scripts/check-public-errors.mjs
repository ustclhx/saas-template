#!/usr/bin/env node
// 服务端捕获到的错误，只有有意公开的业务错误可以交给客户端，其余统一返回固定错误。检查四件事：
// 1. apps/web/src/start.ts 注册了统一出口 serverErrors（server/public-error.ts）；
// 2. 捕获到的错误不直接取 message、stack 或转成字符串：交给客户端前先用 isPublicAppError 判断，
//    写日志把错误对象本身放进 log 的 error 字段（按字段脱敏）；
// 3. 把捕获错误的 code、publicDetails 放进返回或再次抛出的对象前同样先判断；
// 4. 不抛出、不用来拒绝 Promise 字符串或普通对象（页面加载函数也查）：统一出口只认 Error。
// 捕获到的错误指 catch 的变量，以及名为 error / err / cause、类型为 unknown 的参数。判断须写在同一个 catch 或函数里。
// 前三条只查 .ts：页面组件（.tsx）拿到的是已经过出口的错误。确认不会交出内部信息的写法登记在 ALLOW，写明原因。
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as ast from 'typescript/unstable/ast'
import { parseFiles } from './check-deps.mjs'
import { isMain } from './lib/is-main.mjs'

const START = 'apps/web/src/start.ts'
const SCOPE = /^(?:apps|packages|plugins)\/[^/]+\/(?:src|routes)\/.+\.tsx?$/
/** 评测是本机命令行工具，错误只给运行它的人看 */
const SKIPPED = /\.(?:test|gen|d|node)\.tsx?$|^packages\/evals\/|\/__fixtures__\//
const PARAM = /^(?:error|err|cause)$/
const TEXT = new Set(['message', 'stack'])
const FIELDS = new Set(['code', 'publicDetails'])
const EQUALITY = new Set([
  ast.SyntaxKind.EqualsEqualsEqualsToken,
  ast.SyntaxKind.ExclamationEqualsEqualsToken,
])
const FIX =
  '交给客户端前用 @saas/shared 的 isPublicAppError(error) 判断，未知错误直接抛出；写日志用 log 的 error 字段传错误对象'

/** 文件 → 原因。整份文件都不会把未知错误的内容交给客户端时才登记。 */
export const ALLOW = {
  'apps/jobs/src/queues/email.ts': 'EmailSendError 的说明不含收件人与内容，只写日志',
  'apps/web/src/features/ai/conversation.ts': '浏览器端解析接口返回的错误码',
  'apps/web/src/server/server-fn-guard.ts': '只比对框架的固定报错开头，日志里只有函数编号',
  'packages/ai/src/media/workers-ai.ts': '只从说明里取数字错误码',
  'packages/billing/src/errors.ts': '计费记录与审计的统一摘要，已去掉密钥、网址与数据库细节',
  'packages/billing/src/subscription-reconciliation.ts':
    '支付平台取消失败的说明，只经 billingErrorMessage 写进计费记录',
  'packages/platform/src/cloudflare/index.ts': '只从说明里取状态码做重试分类',
  'packages/platform/src/cloudflare/workflow.ts':
    'NonRetryableError 的说明由业务代码写定；另一处只比对平台的固定错误码',
  'packages/shared/src/safe-error.ts': '脱敏实现本身，只留调用栈的帧',
  'plugins/media/src/web/media-tasks.ts': '取消失败的日志字段，只取错误码',
}

const isFunction = (node) =>
  ast.isArrowFunction(node) ||
  ast.isFunctionExpression(node) ||
  ast.isFunctionDeclaration(node) ||
  ast.isMethodDeclaration(node)
const inScope = (path) => SCOPE.test(path) && !SKIPPED.test(path)

const isPlainValue = (node) =>
  node !== undefined &&
  (ast.isStringLiteral(node) ||
    ast.isNoSubstitutionTemplateLiteral(node) ||
    ast.isTemplateExpression(node) ||
    ast.isObjectLiteralExpression(node))

/** 一份源码里的问题；`names` 是当前位置可见的捕获变量 → 它所在的 catch 或函数的源码 */
function findings(source) {
  const found = []
  const report = (node, message) =>
    found.push({ line: source.text.slice(0, node.getStart(source)).split('\n').length, message })
  const guarded = (scope, name) => new RegExp(`\\b(?:isPublicAppError)\\(${name}\\)`).test(scope)
  const caught = (node, names) =>
    !source.fileName.endsWith('.tsx') &&
    ast.isIdentifier(node) &&
    names.has(node.text) &&
    !guarded(names.get(node.text), node.text)
  const visit = (node, names, output, inObject) => {
    let scope = names
    let out = output
    const fields = inObject || ast.isPropertyAssignment(node)
    if (ast.isCatchClause(node) && node.variableDeclaration) {
      const { name } = node.variableDeclaration
      if (ast.isIdentifier(name)) scope = new Map(names).set(name.text, node.getText(source))
    } else if (isFunction(node)) {
      out = false
      for (const { name, type } of node.parameters ?? [])
        if (
          ast.isIdentifier(name) &&
          PARAM.test(name.text) &&
          type?.kind === ast.SyntaxKind.UnknownKeyword
        )
          scope = new Map(scope).set(name.text, node.getText(source))
      // 箭头函数直接返回表达式
      if (ast.isArrowFunction(node) && !ast.isBlock(node.body)) out = true
    }
    if (ast.isReturnStatement(node) || ast.isThrowStatement(node)) out = true
    if (ast.isCallExpression(node)) {
      const callee = node.expression.getText(source)
      if (callee === 'Response.json') out = true
      if (/^log\./.test(callee)) out = false
      if (callee === 'String' && node.arguments.length === 1 && caught(node.arguments[0], scope))
        report(node, `String(${node.arguments[0].text})：${FIX}`)
    }
    if (ast.isTemplateSpan(node) && caught(node.expression, scope))
      report(node, `模板字符串里的 ${node.expression.text}：${FIX}`)
    if (ast.isPropertyAccessExpression(node) && caught(node.expression, scope)) {
      const field = node.name.text
      const compared =
        ast.isBinaryExpression(node.parent) && EQUALITY.has(node.parent.operatorToken.kind)
      if (!compared && (TEXT.has(field) || (out && fields && FIELDS.has(field))))
        report(node, `${node.expression.text}.${field}：${FIX}`)
    }
    const rejected =
      ast.isCallExpression(node) && node.expression.getText(source) === 'Promise.reject'
        ? node.arguments[0]
        : undefined
    if (isPlainValue(ast.isThrowStatement(node) ? node.expression : rejected))
      report(node, '抛出的不是 Error：改为 throw new AppError(code, message)')
    node.forEachChild((child) => visit(child, scope, out, fields))
  }
  visit(source, new Map(), false, false)
  return found
}

export function checkSources(texts, allow = ALLOW) {
  const problems = []
  const start = texts[START]
  if (start !== undefined && !/serializationAdapters:\s*\[\s*serverErrors\b/.test(start))
    problems.push(
      `${START}：createStart 要在 serializationAdapters 的第一项注册 serverErrors（server/public-error.ts）`,
    )
  const files = Object.fromEntries(Object.entries(texts).filter(([path]) => inScope(path)))
  const used = new Set()
  for (const [path, list] of parseFiles(files, findings))
    for (const { line, message } of list) {
      if (allow[path]) used.add(path)
      else problems.push(`${path}:${line} ${message}`)
    }
  for (const path of Object.keys(allow))
    if (texts[path] !== undefined && !used.has(path))
      problems.push(
        `${path}：已经没有需要登记的写法，从 scripts/check-public-errors.mjs 的 ALLOW 删掉`,
      )
  return problems
}

if (isMain(import.meta.url)) {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const paths = execFileSync(
    'git',
    ['ls-files', '-co', '--exclude-standard', '--', 'apps', 'packages', 'plugins'],
    { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  )
    .split('\n')
    .filter((path) => (inScope(path) || path === START) && existsSync(join(root, path)))
  const problems = checkSources(
    Object.fromEntries(paths.map((path) => [path, readFileSync(join(root, path), 'utf8')])),
  )
  if (problems.length > 0) {
    console.error(`服务端错误出口检查失败：\n${problems.map((item) => `- ${item}`).join('\n')}`)
    process.exit(1)
  }
  console.log('服务端错误出口检查通过')
}

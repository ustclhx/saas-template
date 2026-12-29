#!/usr/bin/env node
// 服务端函数与页面数据的错误由 apps/web/src/server/public-error.ts 统一转换后交给浏览器。只检查源码里能确定的两件事：
// 1. apps/web/src/start.ts 的 createStart 在 serializationAdapters 第一项注册了从 public-error.ts 引入的 serverErrors；
// 2. 应用、包与插件的源码不直接抛出、也不用来拒绝 Promise 字符串或普通对象：统一出口只认 Error。
// 经变量或函数返回的普通值、HTTP 接口与插件自己的错误体不在检查范围，由运行用例与 test/front/error-exit.mjs 覆盖。
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as ast from 'typescript/unstable/ast'
import { parseFiles } from './check-deps.mjs'
import { isMain } from './lib/is-main.mjs'

const START = 'apps/web/src/start.ts'
const SCOPE = /^(?:apps|packages|plugins)\/[^/]+\/(?:src|routes)\/.+\.tsx?$/
const SKIPPED = /\.(?:test|gen|d)\.tsx?$|\/__fixtures__\//
const inScope = (path) => SCOPE.test(path) && !SKIPPED.test(path)

/** 去掉括号与类型断言，取实际的表达式 */
function bare(node) {
  let current = node
  while (
    current &&
    (ast.isParenthesizedExpression(current) ||
      ast.isAsExpression(current) ||
      ast.isSatisfiesExpression(current))
  )
    current = current.expression
  return current
}

const isPlainValue = (node) =>
  node !== undefined &&
  (ast.isStringLiteral(node) ||
    ast.isNoSubstitutionTemplateLiteral(node) ||
    ast.isTemplateExpression(node) ||
    ast.isObjectLiteralExpression(node))

const isCall = (node, name) =>
  ast.isCallExpression(node) && ast.isIdentifier(node.expression) && node.expression.text === name

/** `Promise.reject(value)` 的 value；不是这种调用时返回 undefined */
function rejected(node) {
  if (!ast.isCallExpression(node)) return undefined
  const callee = node.expression
  return ast.isPropertyAccessExpression(callee) &&
    ast.isIdentifier(callee.expression) &&
    callee.expression.text === 'Promise' &&
    callee.name.text === 'reject'
    ? node.arguments[0]
    : undefined
}

/** createStart 的回调直接返回的对象；写成别的形式时返回 undefined */
function startOptions(call) {
  const callback = bare(call.arguments[0])
  if (!callback || !ast.isArrowFunction(callback)) return undefined
  const body = ast.isBlock(callback.body)
    ? bare(callback.body.statements.findLast((item) => ast.isReturnStatement(item))?.expression)
    : bare(callback.body)
  return body && ast.isObjectLiteralExpression(body) ? body : undefined
}

function read(source) {
  const plain = []
  let imported = false
  let registered = false
  const visit = (node) => {
    if (
      ast.isImportDeclaration(node) &&
      ast.isStringLiteral(node.moduleSpecifier) &&
      node.moduleSpecifier.text === './server/public-error.ts'
    ) {
      const bindings = node.importClause?.namedBindings
      if (bindings && ast.isNamedImports(bindings))
        imported ||= bindings.elements.some(
          (item) => item.name.text === 'serverErrors' && !item.propertyName,
        )
    }
    if (isCall(node, 'createStart')) {
      const property = startOptions(node)?.properties.find(
        (item) =>
          ast.isPropertyAssignment(item) &&
          ast.isIdentifier(item.name) &&
          item.name.text === 'serializationAdapters',
      )
      const list = property && bare(property.initializer)
      const first = list && ast.isArrayLiteralExpression(list) ? list.elements[0] : undefined
      registered ||= Boolean(first && ast.isIdentifier(first) && first.text === 'serverErrors')
    }
    if (isPlainValue(bare(ast.isThrowStatement(node) ? node.expression : rejected(node))))
      plain.push(source.text.slice(0, node.getStart(source)).split('\n').length)
    node.forEachChild(visit)
  }
  visit(source)
  return { plain, registered: imported && registered }
}

export function checkSources(texts) {
  const files = Object.fromEntries(Object.entries(texts).filter(([path]) => inScope(path)))
  const problems = []
  for (const [path, { plain, registered }] of parseFiles(files, read)) {
    if (path === START && !registered)
      problems.push(
        `${path}：createStart 要在 serializationAdapters 的第一项注册从 ./server/public-error.ts 引入的 serverErrors`,
      )
    for (const line of plain)
      problems.push(
        `${path}:${line} 抛出的不是 Error：业务结果改为 throw new AppError(code, message, { publicDetails })`,
      )
  }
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
    .filter((path) => inScope(path) && existsSync(join(root, path)))
  const problems = checkSources(
    Object.fromEntries(paths.map((path) => [path, readFileSync(join(root, path), 'utf8')])),
  )
  if (problems.length > 0) {
    console.error(`错误出口检查失败：\n${problems.map((item) => `- ${item}`).join('\n')}`)
    process.exit(1)
  }
  console.log('错误出口检查通过')
}

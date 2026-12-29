#!/usr/bin/env node
// 服务端函数与页面数据的错误由 apps/web/src/server/public-error.ts 统一转换后交给浏览器。只检查源码里能确定的两件事：
// 1. apps/web/src/start.ts 按约定的固定写法注册了统一出口（写法见 START_FORM），实际是否生效由 test/front/error-exit.mjs 核对；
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
const START_FORM = `${START} 只认这一种写法：
    import { createStart } from '@tanstack/react-start'
    import { serverErrors } from './server/public-error.ts'
    export const startInstance = createStart(() => ({
      serializationAdapters: [serverErrors],
      // 其他选项逐项写在这里
    }))
  两处导入不用别名；箭头函数直接返回对象；对象里不用展开和计算出来的属性名，serializationAdapters 只写一次，第一项是 serverErrors`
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

const isNamed = (node, name) => node && ast.isIdentifier(node) && node.text === name

/** 从指定模块按原名引入（不支持别名和仅类型的引入） */
const importsName = (source, module, name) =>
  source.statements.some((node) => {
    if (!ast.isImportDeclaration(node) || node.moduleSpecifier.text !== module) return false
    const bindings = node.importClause?.namedBindings
    return (
      bindings !== undefined &&
      ast.isNamedImports(bindings) &&
      bindings.elements.some((item) => isNamed(item.name, name) && !item.propertyName)
    )
  })

/** `export const startInstance = createStart(() => ({ … }))` 里的对象；写成别的形式时返回 undefined */
function startOptions(source) {
  for (const node of source.statements) {
    if (!ast.isVariableStatement(node)) continue
    if (!node.modifiers?.some((item) => item.kind === ast.SyntaxKind.ExportKeyword)) continue
    for (const { name, initializer } of node.declarationList.declarations) {
      if (!isNamed(name, 'startInstance')) continue
      if (!initializer || !ast.isCallExpression(initializer)) return undefined
      const [callback] = initializer.arguments
      if (!isNamed(initializer.expression, 'createStart')) return undefined
      if (!callback || !ast.isArrowFunction(callback) || callback.modifiers?.length)
        return undefined
      if (!ast.isParenthesizedExpression(callback.body)) return undefined
      const options = callback.body.expression
      return ast.isObjectLiteralExpression(options) ? options : undefined
    }
  }
  return undefined
}

function isRegistered(source) {
  const properties = startOptions(source)?.properties
  if (!properties) return false
  // 展开和计算出来的属性名都可能覆盖前面写的值
  if (properties.some((item) => !item.name || ast.isComputedPropertyName(item.name))) return false
  const found = properties.filter((item) => item.name.text === 'serializationAdapters')
  const list = found.length === 1 && ast.isPropertyAssignment(found[0]) && found[0].initializer
  return Boolean(
    list &&
      ast.isArrayLiteralExpression(list) &&
      isNamed(list.elements[0], 'serverErrors') &&
      importsName(source, '@tanstack/react-start', 'createStart') &&
      importsName(source, './server/public-error.ts', 'serverErrors'),
  )
}

function plainThrows(source) {
  const lines = []
  const visit = (node) => {
    if (isPlainValue(bare(ast.isThrowStatement(node) ? node.expression : rejected(node))))
      lines.push(source.text.slice(0, node.getStart(source)).split('\n').length)
    node.forEachChild(visit)
  }
  visit(source)
  return lines
}

export function checkSources(texts) {
  const files = Object.fromEntries(Object.entries(texts).filter(([path]) => inScope(path)))
  const problems = []
  for (const [path, lines] of parseFiles(files, plainThrows))
    for (const line of lines)
      problems.push(
        `${path}:${line} 抛出的不是 Error：业务结果改为 throw new AppError(code, message, { publicDetails })`,
      )
  return problems
}

/** text 是 start.ts 的内容；文件不存在时传 undefined */
export function checkStart(text) {
  if (text === undefined) return [`没有找到 ${START}。${START_FORM}`]
  const registered = parseFiles({ [START]: text }, isRegistered).get(START)
  return registered ? [] : [`统一出口没有按约定注册。${START_FORM}`]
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
  const start = join(root, START)
  const problems = [
    ...checkStart(existsSync(start) ? readFileSync(start, 'utf8') : undefined),
    ...checkSources(
      Object.fromEntries(paths.map((path) => [path, readFileSync(join(root, path), 'utf8')])),
    ),
  ]
  if (problems.length > 0) {
    console.error(`错误出口检查失败：\n${problems.map((item) => `- ${item}`).join('\n')}`)
    process.exit(1)
  }
  console.log('错误出口检查通过')
}

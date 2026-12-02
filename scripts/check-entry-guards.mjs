// 两条规则：
// 1. 禁止脚本手写「是否被直接运行」的入口判断，统一使用 scripts/lib/is-main.mjs 的 isMain。
//    手写形式（`file://${argv[1]}`、pathToFileURL(argv[1]).href、URL 的 pathname、resolve 后比较等）
//    在路径含空格或中文、或经符号链接运行时判断失败，检查脚本会什么都不做并以 0 退出（见 is-main.mjs）。
// 2. 禁止把由 import.meta.url 构造的 URL 的 pathname 当文件系统路径（如 `new URL('..', import.meta.url).pathname`）：
//    pathname 是百分号编码的，路径含空格或中文时指向不存在的位置（#591 修过 58 处）。改用 node:url 的 fileURLToPath。
//    这条规则覆盖仓库内全部 JS / TS 源码，不只是脚本目录。
// 用语法树而不是正则：比较可能跨行、经中间变量，注释与字符串里的同样写法不算。
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import * as ast from 'typescript/unstable/ast'
import { API } from 'typescript/unstable/async'
import { isMain } from './lib/is-main.mjs'

const MESSAGE =
  '手写入口判断（process.argv[1] 与 import.meta.url 比较）在路径含空格、中文或经符号链接时会失败；改用 scripts/lib/is-main.mjs 的 isMain(import.meta.url)'
const PATHNAME_MESSAGE =
  '由 import.meta.url 构造的 URL 的 pathname 是百分号编码的，路径含空格或中文时指向不存在的位置；改用 node:url 的 fileURLToPath(new URL(…, import.meta.url))'
const MAIN_MESSAGE =
  'import.meta.main 在 Node 22 中不存在（恒为 undefined），入口代码会静默不执行；改用 scripts/lib/is-main.mjs 的 isMain(import.meta.url)'

// 检查范围：根 scripts 与各应用、各包的 scripts 目录。
const SCOPE = /^(scripts|apps\/[^/]+\/scripts|packages\/[^/]+\/scripts)\/.*\.[cm]?[jt]s$/
// is-main.mjs 是唯一允许比较的实现；本检查的测试以源码字符串形式列出各种手写写法。
const EXEMPT = new Set(['scripts/lib/is-main.mjs', 'scripts/check-entry-guards.test.mjs'])
// pathname 规则的范围：仓库内全部 JS / TS 源码（应用、包、插件、测试与配置）。
const SOURCE = /\.(?:[cm]?[jt]s|[jt]sx)$/
const SKIPPED_DIRS = /(?:^|\/)(?:node_modules|dist|build|coverage|\.wrangler|\.output|\.turbo)\//

const COMPARISONS = new Set([
  ast.SyntaxKind.EqualsEqualsEqualsToken,
  ast.SyntaxKind.ExclamationEqualsEqualsToken,
  ast.SyntaxKind.EqualsEqualsToken,
  ast.SyntaxKind.ExclamationEqualsToken,
])
const COMPARE_METHODS = new Set(['endsWith', 'startsWith', 'includes', 'localeCompare'])

export function inScope(path) {
  return SCOPE.test(path) && !path.includes('/node_modules/') && !EXEMPT.has(path)
}

export function inPathnameScope(path) {
  return SOURCE.test(path) && !SKIPPED_DIRS.test(path) && !path.endsWith('.d.ts')
}

const isImportMeta = (node) => ast.isMetaProperty(node) && node.name.text === 'meta'
const isArgv = (node) =>
  (ast.isIdentifier(node) && node.text === 'argv') ||
  (ast.isPropertyAccessExpression(node) && node.name.text === 'argv')
const isOne = (node) => node && ast.isNumericLiteral(node) && Number(node.text) === 1

// 去掉括号、类型断言与非空断言，`(new URL(...) as URL)!.pathname` 与直接写法相同
function unwrap(node) {
  let current = node
  while (
    ast.isParenthesizedExpression(current) ||
    ast.isAsExpression(current) ||
    ast.isNonNullExpression(current) ||
    ast.isSatisfiesExpression(current)
  )
    current = current.expression
  return current
}

function findPathnameUses(source) {
  // 等于 import.meta.url 的字符串变量，与由它构造的 URL 变量
  const metaNames = new Set()
  const urlNames = new Set()
  const isMetaUrl = (node) => {
    const target = unwrap(node)
    return (
      (ast.isPropertyAccessExpression(target) &&
        isImportMeta(target.expression) &&
        target.name.text === 'url') ||
      (ast.isCallExpression(target) &&
        ast.isPropertyAccessExpression(target.expression) &&
        isImportMeta(target.expression.expression) &&
        target.expression.name.text === 'resolve') ||
      (ast.isIdentifier(target) && metaNames.has(target.text))
    )
  }
  // `new URL(..., import.meta.url)`、`new URL(import.meta.url)`，或以这类 URL 为基准再构造的 URL
  const isSelfUrl = (node) => {
    const target = unwrap(node)
    if (ast.isIdentifier(target)) return urlNames.has(target.text)
    return (
      ast.isNewExpression(target) &&
      ast.isIdentifier(target.expression) &&
      target.expression.text === 'URL' &&
      (target.arguments ?? []).some((arg) => isMetaUrl(arg) || isSelfUrl(arg))
    )
  }
  for (let added = true; added; ) {
    added = false
    const collect = (node) => {
      if (ast.isVariableDeclaration(node) && node.initializer && ast.isIdentifier(node.name)) {
        const name = node.name.text
        if (!metaNames.has(name) && isMetaUrl(node.initializer)) {
          metaNames.add(name)
          added = true
        }
        if (!urlNames.has(name) && isSelfUrl(node.initializer)) {
          urlNames.add(name)
          added = true
        }
      }
      node.forEachChild(collect)
    }
    collect(source)
  }

  const findings = []
  const report = (node) =>
    findings.push({
      line: source.text.slice(0, node.getStart(source)).split('\n').length,
      message: PATHNAME_MESSAGE,
      rule: 'url-pathname',
    })
  const visit = (node) => {
    if (
      ast.isPropertyAccessExpression(node) &&
      node.name.text === 'pathname' &&
      isSelfUrl(node.expression)
    )
      return report(node)
    if (
      ast.isElementAccessExpression(node) &&
      ast.isStringLiteral(node.argumentExpression) &&
      node.argumentExpression.text === 'pathname' &&
      isSelfUrl(node.expression)
    )
      return report(node)
    // `const { pathname } = new URL(..., import.meta.url)`
    if (
      ast.isVariableDeclaration(node) &&
      node.initializer &&
      ast.isObjectBindingPattern(node.name) &&
      isSelfUrl(node.initializer) &&
      node.name.elements.some(
        (element) =>
          (element.propertyName && ast.isIdentifier(element.propertyName)
            ? element.propertyName.text
            : ast.isIdentifier(element.name) && element.name.text) === 'pathname',
      )
    )
      return report(node)
    node.forEachChild(visit)
  }
  visit(source)
  return findings
}

function findEntryGuards(source) {
  const selfNames = new Set()
  const entryNames = new Set()
  // `import.meta.url`、`import.meta.filename`，或由它们求得的变量
  const isSelf = (node) =>
    (ast.isPropertyAccessExpression(node) &&
      isImportMeta(node.expression) &&
      (node.name.text === 'url' || node.name.text === 'filename')) ||
    (ast.isIdentifier(node) && selfNames.has(node.text))
  // `argv[1]`、`argv.at(1)`，或由它们求得的变量
  const isEntry = (node) =>
    (ast.isElementAccessExpression(node) &&
      isArgv(node.expression) &&
      isOne(node.argumentExpression)) ||
    (ast.isCallExpression(node) &&
      ast.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'at' &&
      isArgv(node.expression.expression) &&
      isOne(node.arguments[0])) ||
    (ast.isIdentifier(node) && entryNames.has(node.text))
  const contains = (node, test) => {
    if (!node) return false
    if (test(node)) return true
    let found = false
    node.forEachChild((child) => {
      if (!found && contains(child, test)) found = true
    })
    return found
  }

  // 第一遍：记下由自身路径或入口参数求得的变量，包括 `const [, entry] = process.argv`。
  // 变量可能引用前面声明的变量，重复到不再新增为止。
  for (let added = true; added; ) {
    added = false
    const collect = (node) => {
      if (ast.isVariableDeclaration(node) && node.initializer) {
        if (ast.isIdentifier(node.name)) {
          const name = node.name.text
          if (!selfNames.has(name) && contains(node.initializer, isSelf)) {
            selfNames.add(name)
            added = true
          }
          if (!entryNames.has(name) && contains(node.initializer, isEntry)) {
            entryNames.add(name)
            added = true
          }
        } else if (ast.isArrayBindingPattern(node.name) && isArgv(node.initializer)) {
          const second = node.name.elements[1]
          if (second && ast.isBindingElement(second) && ast.isIdentifier(second.name)) {
            if (!entryNames.has(second.name.text)) {
              entryNames.add(second.name.text)
              added = true
            }
          }
        }
      }
      node.forEachChild(collect)
    }
    collect(source)
  }

  const findings = []
  const report = (node, message) =>
    findings.push({
      line: source.text.slice(0, node.getStart(source)).split('\n').length,
      message,
      rule: message === MAIN_MESSAGE ? 'import-meta-main' : 'entry-guard',
    })
  const pair = (a, b) =>
    (contains(a, isSelf) && contains(b, isEntry)) || (contains(a, isEntry) && contains(b, isSelf))
  const visit = (node) => {
    if (ast.isBinaryExpression(node) && COMPARISONS.has(node.operatorToken.kind)) {
      if (pair(node.left, node.right)) return report(node, MESSAGE)
    }
    if (
      ast.isCallExpression(node) &&
      ast.isPropertyAccessExpression(node.expression) &&
      COMPARE_METHODS.has(node.expression.name.text) &&
      node.arguments.some((arg) => pair(node.expression.expression, arg))
    ) {
      return report(node, MESSAGE)
    }
    if (
      ast.isPropertyAccessExpression(node) &&
      isImportMeta(node.expression) &&
      node.name.text === 'main'
    ) {
      return report(node, MAIN_MESSAGE)
    }
    node.forEachChild(visit)
  }
  visit(source)
  return findings
}

export async function checkEntryGuards(root, paths) {
  const diagnostics = []
  // 先按文本预筛，只把可能命中的文件交给语法分析
  const entryFiles = new Set()
  const pathnameFiles = new Set()
  for (const path of paths) {
    const entry = inScope(path)
    const pathname = inPathnameScope(path)
    if ((!entry && !pathname) || !existsSync(resolve(root, path))) continue
    const text = readFileSync(resolve(root, path), 'utf8')
    if (
      entry &&
      ((text.includes('argv') && text.includes('import.meta')) || text.includes('import.meta.main'))
    )
      entryFiles.add(path)
    if (pathname && text.includes('import.meta') && text.includes('pathname'))
      pathnameFiles.add(path)
  }
  const files = [...new Set([...entryFiles, ...pathnameFiles])]
  if (!files.length) return diagnostics
  const configPath = resolve(root, '__entry_guards_check__.json')
  const config = JSON.stringify({
    compilerOptions: {
      allowJs: true,
      jsx: 'preserve',
      noEmit: true,
      noLib: true,
      noResolve: true,
    },
    files: files.map((path) => resolve(root, path)),
  })
  const api = new API({
    cwd: root,
    fs: {
      readFile: (path) => (path === configPath ? config : undefined),
      fileExists: (path) => (path === configPath ? true : undefined),
    },
  })
  try {
    const snapshot = await api.updateSnapshot({ openProjects: [configPath] })
    const project = snapshot.getProject(configPath)
    if (!project) throw new Error('Entry guard checker could not load its TypeScript project')
    for (const path of files) {
      const source = await project.program.getSourceFile(resolve(root, path))
      if (!source) throw new Error(`Entry guard checker could not parse ${path}`)
      const findings = [
        ...(entryFiles.has(path) ? findEntryGuards(source) : []),
        ...(pathnameFiles.has(path) ? findPathnameUses(source) : []),
      ].sort((a, b) => a.line - b.line)
      for (const finding of findings) diagnostics.push({ path, ...finding })
    }
    await snapshot.dispose()
  } finally {
    await api.close()
  }
  return diagnostics
}

if (isMain(import.meta.url)) {
  const root = resolve(process.argv[2] ?? resolve(import.meta.dirname, '..'))
  const paths = [
    ...new Set(
      execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z'], {
        cwd: root,
        encoding: 'utf8',
      })
        .split('\0')
        .filter(Boolean),
    ),
  ]
  const diagnostics = await checkEntryGuards(root, paths)
  for (const item of diagnostics) console.error(`${item.path}:${item.line}: ${item.message}`)
  if (diagnostics.length) process.exitCode = 1
  else console.log('Entry guard check passed')
}

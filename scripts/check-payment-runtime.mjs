// 测试运行时不得进入生产代码，两条规则：
// 1. 生产源码不得引用旧测试支付工厂：导入别名与 namespace 调用也必须经过环境工厂。
// 2. 生产入口（各应用、包、插件的 src，应用的 scripts 与生产 Vite 配置）不得导入 e2e/ 目录下的模块或
//    `virtual:e2e-*` 虚拟模块。e2e 的 Worker 夹具（如 apps/web/e2e/siteverify-worker.ts 对 Turnstile siteverify
//    的拦截）只能由 e2e 专用的 Vite 配置注入；一旦被生产入口导入，就会随构建产物上线。
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import * as ast from 'typescript/unstable/ast'
import { API } from 'typescript/unstable/async'
import { isMain } from './lib/is-main.mjs'

const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$/
// 生产构建会打包的源码：应用、包与插件的 src，应用的构建脚本，以及生产构建用的 Vite 配置
const PRODUCTION =
  /^(?:(?:apps|packages|plugins)\/[^/]+\/src\/.*|apps\/[^/]+\/scripts\/.*|apps\/[^/]+\/vite(?:\.node)?\.config)\.[cm]?[jt]sx?$/
const E2E_SPECIFIER = /(?:^|\/)e2e(?:\/|$)|^virtual:e2e-/
const E2E_MESSAGE =
  'Production code must not import e2e fixtures; inject them from an e2e-only Vite config'

/** 模块说明符：import / export 声明、动态 import()、require()、import x = require() */
function moduleSpecifier(node) {
  if (ast.isImportDeclaration(node) || ast.isExportDeclaration(node)) return node.moduleSpecifier
  if (ast.isImportEqualsDeclaration(node) && ast.isExternalModuleReference(node.moduleReference))
    return node.moduleReference.expression
  if (
    ast.isCallExpression(node) &&
    (node.expression.kind === ast.SyntaxKind.ImportKeyword ||
      (ast.isIdentifier(node.expression) && node.expression.text === 'require'))
  )
    return node.arguments[0]
}

export async function checkPaymentRuntime(root, paths) {
  const diagnostics = []
  const files = paths.filter((path) => {
    if (!PRODUCTION.test(path) || TEST_FILE.test(path)) return false
    const text = readFileSync(resolve(root, path), 'utf8')
    return (
      (path !== 'packages/billing/src/runtime.ts' && text.includes('createTestPaymentRuntime')) ||
      text.includes('e2e')
    )
  })
  if (!files.length) return diagnostics
  const configPath = resolve(root, '__payment_runtime_check__.json')
  const config = JSON.stringify({
    compilerOptions: { allowJs: true, noEmit: true, noLib: true, jsx: 'preserve' },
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
    if (!project) throw new Error('Payment checker could not load its TypeScript project')
    for (const path of files) {
      const source = await project.program.getSourceFile(resolve(root, path))
      if (!source) throw new Error(`Payment checker could not parse ${path}`)
      const report = (node, message) =>
        diagnostics.push({
          path,
          line: source.text.slice(0, node.getStart(source)).split('\n').length,
          message,
        })
      const visit = (node) => {
        if (
          path !== 'packages/billing/src/runtime.ts' &&
          (ast.isIdentifier(node) || ast.isStringLiteral(node)) &&
          node.text === 'createTestPaymentRuntime'
        ) {
          report(node, 'Use createPaymentRuntime for environment-aware payments')
        }
        const specifier = moduleSpecifier(node)
        if (
          specifier &&
          (ast.isStringLiteral(specifier) || ast.isNoSubstitutionTemplateLiteral(specifier)) &&
          E2E_SPECIFIER.test(specifier.text)
        ) {
          report(specifier, E2E_MESSAGE)
        }
        node.forEachChild(visit)
      }
      visit(source)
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
  const diagnostics = await checkPaymentRuntime(root, paths)
  for (const item of diagnostics) console.error(`${item.path}:${item.line}: ${item.message}`)
  if (diagnostics.length) process.exitCode = 1
  else console.log('Payment runtime check passed')
}

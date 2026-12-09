#!/usr/bin/env node
// 后台文案与站点文案分开（admin-charts-console 决策 4）：后台固定中英文，单独编成 src/paraglide-admin。
// 检查四件事，报错写明该怎么改：
// 1. 后台代码（后台路由、features/admin，以及它们沿 import 用到的模块）只用 paraglide-admin，不用站点的 paraglide；
// 2. 后台文案（paraglide-admin）只在后台代码里用：站点代码不直接引用，公开入口（站点路由、根布局、
//    客户端入口）沿 import 也走不到引用后台文案的模块，避免进公开页的脚本（测试不限）；
// 3. 站点文案（messages/、plugins/<id>/messages/）里没有 admin_ 开头的键；
// 4. 后台文案的 en 与 zh 文件、键一一对应；
// 5. 后台页面（后台路由与后台闭包里的 .tsx）不用 toISOString / toLocaleString 等直接显示时间，改用 formatDateTime。
// 6. 后台列表的列名（键含 _col_）不写 UTC：列表时间都经 formatDateTime 按 admin.timeZone 显示。
// 导入按语法树解析（scripts/check-deps.mjs），单双引号、单条文案导入、export from、import() 都算。
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as ts from 'typescript/unstable/ast'
import { importsOfFiles, parseFiles } from './check-deps.mjs'
import { isMain } from './lib/is-main.mjs'

const WEB_SRC = 'apps/web/src'
const ADMIN_LOCALES = ['en', 'zh']
/** 后台代码的起点：从这些目录出发沿 import 求闭包 */
const ADMIN_ROOTS = [/^apps\/web\/src\/routes\/admin\//, /^apps\/web\/src\/features\/admin\//]
const PLUGIN_ADMIN_ROUTES = /^plugins\/[^/]+\/routes\/admin\//
const ADMIN_ROUTE_FILE = /^apps\/web\/src\/routes\/admin\//
/** 公开入口：站点路由（含根布局）、客户端与路由器入口、插件的非后台路由 */
const SITE_ENTRIES = [
  /^apps\/web\/src\/routes\/(?!admin\/)/,
  /^apps\/web\/src\/(?:client|router|start)\.tsx?$/,
  /^plugins\/[^/]+\/routes\/(?!admin\/)/,
]
/** 只在服务端运行的模块（*.server.ts）不进浏览器脚本，公开入口不沿它往下走 */
const SERVER_ONLY = /\.server\.[cm]?[jt]sx?$/
/**
 * 可以引用后台文案、又不在后台闭包里的文件：服务端按请求设置后台语言。
 * 公开入口走到这里不算问题（只在服务端运行）。
 */
const ADMIN_COPY_ENTRIES = [/^apps\/web\/src\/features\/i18n\/admin-locale\.server\.ts$/]
/**
 * 站点与后台共用的模块：后台调用时传入后台文字、或只取其中与文案无关的部分。后台另引底层组件会让打包拆出
 * 新的分包、首页脚本变大，所以共用同一个模块；新增条目时确认后台的每处调用都传了文字。
 */
export const SHARED_WITH_LABELS = [
  'apps/web/src/features/theme/theme-toggle.tsx',
  // 后台只取其中的 languageName（语言自称，不含文案）
  'apps/web/src/features/i18n/language-controls.tsx',
]
const TEST_FILE = /\.test\.[cm]?[jt]sx?$/
/** Paraglide 生成目录下的任何模块（messages.js、messages/_index.js、单条文案、runtime、server、registry） */
const SITE_IMPORT = /(?:^|\/)paraglide(?:\/|$)/
const ADMIN_IMPORT = /(?:^|\/)paraglide-admin(?:\/|$)/
/** Vite 默认解析的扩展名（resolve.extensions，去掉 .json） */
const MODULE_EXTENSIONS = ['.mjs', '.js', '.mts', '.ts', '.jsx', '.tsx']
/** 写成 .js/.jsx/.mjs 的导入在源码里实际是 TS 文件 */
const TS_FOR_JS = {
  '\\.js$': ['.ts', '.tsx'],
  '\\.jsx$': ['.tsx'],
  '\\.mjs$': ['.mts'],
}
/** 路由树由框架按路由拆分，公开入口不沿它走进后台路由 */
const ROUTE_TREE = /(?:^|\/)routeTree\.gen\.ts$/

function walk(dir, out = []) {
  if (!existsSync(dir)) return out
  for (const name of readdirSync(dir)) {
    if (['node_modules', 'paraglide', 'paraglide-admin', 'dist', '.output'].includes(name)) continue
    const path = join(dir, name)
    if (statSync(path).isDirectory()) walk(path, out)
    else if (/\.(?:[cm]?[jt]sx?)$/.test(name)) out.push(path)
  }
  return out
}

function sourceFiles(root) {
  return [...walk(join(root, WEB_SRC)), ...walk(join(root, 'plugins'))].map((path) =>
    relative(root, path).split(sep).join('/'),
  )
}

/** 每个文件的导入（语法树解析） */
/** 每个文件构建后仍存在的导入（语法树解析；import type 等只在类型检查里的导入不算，构建时会删掉） */
function importTable(files, read) {
  const parsed = importsOfFiles(Object.fromEntries(files.map((file) => [file, read(file)])))
  return (file) =>
    (parsed.get(file) ?? []).filter(({ typeOnly }) => !typeOnly).map(({ specifier }) => specifier)
}

function resolveImport(root, from, spec) {
  let base
  if (spec.startsWith('@web/')) base = join(root, WEB_SRC, spec.slice('@web/'.length))
  else if (spec.startsWith('.')) base = resolve(dirname(join(root, from)), spec)
  else return null
  // 与 Vite 的解析一致：原路径、.js 写法对应的 TS 源文件、补扩展名、目录入口 index.*
  const candidates = [
    base,
    ...[/\.js$/, /\.jsx$/, /\.mjs$/].flatMap((re) =>
      re.test(base) ? TS_FOR_JS[re.source].map((ext) => base.replace(re, ext)) : [],
    ),
    ...MODULE_EXTENSIONS.map((ext) => `${base}${ext}`),
    ...MODULE_EXTENSIONS.map((ext) => join(base, `index${ext}`)),
  ]
  for (const candidate of candidates)
    if (existsSync(candidate) && statSync(candidate).isFile())
      return relative(root, candidate).split(sep).join('/')
  return null
}

/** 后台代码：起点目录与插件后台路由的全部文件，加上沿 import 用到的模块（生成的注册表与文案产物不再往下走） */
function adminClosure(root, files, importsOf) {
  const starts = files.filter(
    (file) =>
      !TEST_FILE.test(file) &&
      (ADMIN_ROOTS.some((re) => re.test(file)) || PLUGIN_ADMIN_ROUTES.test(file)),
  )
  const seen = new Set()
  const queue = [...starts]
  while (queue.length) {
    const file = queue.pop()
    if (seen.has(file)) continue
    seen.add(file)
    if (file.endsWith('.gen.ts')) continue
    for (const spec of importsOf(file)) {
      const target = resolveImport(root, file, spec)
      // 共用模块不算后台代码，也不沿它往下走
      if (
        target &&
        !TEST_FILE.test(target) &&
        !seen.has(target) &&
        !SHARED_WITH_LABELS.includes(target)
      )
        queue.push(target)
    }
  }
  return seen
}

/** 公开入口沿 import 能走到的模块，值为从哪个文件走来（用于报错时写出路径） */
function siteClosure(root, files, importsOf) {
  const from = new Map()
  const queue = files.filter(
    (file) => !TEST_FILE.test(file) && SITE_ENTRIES.some((re) => re.test(file)),
  )
  for (const file of queue) from.set(file, null)
  while (queue.length) {
    const file = queue.shift()
    if (SERVER_ONLY.test(file) || ROUTE_TREE.test(file)) continue
    for (const spec of importsOf(file)) {
      const target = resolveImport(root, file, spec)
      if (target && !TEST_FILE.test(target) && !from.has(target)) {
        from.set(target, file)
        queue.push(target)
      }
    }
  }
  return from
}

function chain(from, file) {
  const path = [file]
  for (let at = from.get(file); at; at = from.get(at)) path.unshift(at)
  return path.join(' → ')
}

/** 测试与被测文件同属一边：后台模块的测试按后台文案断言 */
function testSubject(file) {
  return file.replace(TEST_FILE, '.tsx')
}

export function checkImports(root, files = sourceFiles(root), read = defaultRead(root)) {
  const importsOf = importTable(files, read)
  const admin = adminClosure(root, files, importsOf)
  const site = siteClosure(root, files, importsOf)
  const isAdminFile = (file) =>
    admin.has(file) ||
    (TEST_FILE.test(file) &&
      (ADMIN_ROOTS.some((re) => re.test(file)) ||
        PLUGIN_ADMIN_ROUTES.test(file) ||
        [testSubject(file), testSubject(file).replace(/\.tsx$/, '.ts')].some((f) => admin.has(f))))
  const problems = []
  for (const file of files) {
    const specs = importsOf(file)
    if (isAdminFile(file)) {
      for (const spec of specs)
        if (SITE_IMPORT.test(spec))
          problems.push(
            `${file}: 后台代码引用了站点文案 ${spec}。改为从 paraglide-admin 导入，文案放进 apps/web/messages-admin/{en,zh}/ 或 plugins/<id>/messages-admin/{en,zh}/；与站点共用的组件改为由调用方传入文字`,
          )
    }
    if (TEST_FILE.test(file) || ADMIN_COPY_ENTRIES.some((re) => re.test(file))) continue
    const adminSpec = specs.find((spec) => ADMIN_IMPORT.test(spec))
    if (!adminSpec) continue
    if (site.has(file) && !SERVER_ONLY.test(file))
      problems.push(
        `${file}: 引用了后台文案 ${adminSpec}，又能从公开入口走到（${chain(site, file)}），后台文案会进公开页的脚本。把后台专用的部分移到 features/admin/ 并只由后台路由引用，或改由调用方传入文字；插件 web 入口的后台菜单名写文案键（label: '<键>'）`,
      )
    else if (!isAdminFile(file))
      problems.push(
        `${file}: 站点代码引用了后台文案 ${adminSpec}。站点页面（含根布局与公开页）改用站点文案 paraglide，文案放进 apps/web/messages/<语言>/；只给后台用的模块放到 features/admin/ 或由后台路由引用`,
      )
  }
  return problems
}

/**
 * 后台路由的 `head` 不直接调用后台文案（admin-charts-console 任务 5.4）：head 与 beforeLoad、loader 不按路由拆包，
 * 会进所有页面（含首页）的水合脚本，静态导入的后台文案连同后台语言运行时一起进去。标题在 beforeLoad 里经 import()
 * 取好放进 context（如 `title`），head 只读 `match.context.title`；后台布局见 routes/admin/route.tsx。
 * 按语法树找出后台文案的导入名（`m`、改名的 `m as copy`、单条文案），head 里出现任何一个文案调用都报错；
 * `*_COPY` 这类按当前语言取值的对象同样不许用。构建后的 check-home-bundle 另按 sourcemap 检查水合脚本。
 */
export function checkAdminHeads(files, read) {
  const targets = files.filter(
    (file) =>
      !TEST_FILE.test(file) && (ADMIN_ROUTE_FILE.test(file) || PLUGIN_ADMIN_ROUTES.test(file)),
  )
  const found = parseFiles(
    Object.fromEntries(targets.map((file) => [file, read(file)])),
    headProblemsOf,
  )
  return targets.flatMap((file) =>
    (found.get(file) ?? []).map(
      ({ line, text }) =>
        `${file}:${line}: 后台路由的 head 里直接用了后台文案 ${text}，会进所有页面的水合脚本。改为在 beforeLoad 里经 import() 取标题：beforeLoad: async ({ context }) => ({ title: (await import('<只被按需加载的标题模块>')).<函数>(context.admin.locale) })，head 读 match.context.title`,
    ),
  )
}

/**
 * 后台时间显示统一走 features/admin/ui.tsx 的 formatDateTime（按 admin.timeZone 显示「月-日 时:分」，
 * admin-charts-console 决策 9）。后台路由（含插件后台路由）与后台闭包里的页面组件（.tsx）不许直接调用
 * toISOString / toLocaleString / toLocaleDateString / toLocaleTimeString；提交给服务端的时间转换放进 .ts 模块。
 */
const RAW_TIME_METHODS = new Set([
  'toISOString',
  'toLocaleString',
  'toLocaleDateString',
  'toLocaleTimeString',
])

export function checkAdminTimes(root, files = sourceFiles(root), read = defaultRead(root)) {
  const admin = adminClosure(root, files, importTable(files, read))
  const targets = files.filter(
    (file) =>
      !TEST_FILE.test(file) &&
      (ADMIN_ROUTE_FILE.test(file) ||
        PLUGIN_ADMIN_ROUTES.test(file) ||
        (admin.has(file) && file.endsWith('.tsx'))),
  )
  const found = parseFiles(
    Object.fromEntries(targets.map((file) => [file, read(file)])),
    (source) => {
      const problems = []
      // 方法名：点访问 date.toISOString() 与方括号字符串访问 date['toISOString']() 同样拦
      const methodOf = (callee) => {
        if (ts.isPropertyAccessExpression(callee)) return callee.name.text
        if (
          ts.isElementAccessExpression(callee) &&
          (ts.isStringLiteral(callee.argumentExpression) ||
            ts.isNoSubstitutionTemplateLiteral(callee.argumentExpression))
        )
          return callee.argumentExpression.text
        return undefined
      }
      const visit = (node) => {
        const method = ts.isCallExpression(node) ? methodOf(node.expression) : undefined
        if (method && RAW_TIME_METHODS.has(method)) {
          const { line } = source.getLineAndCharacterOfPosition(node.getStart(source))
          problems.push({ line: line + 1, method })
        }
        node.forEachChild(visit)
      }
      visit(source)
      return problems
    },
  )
  return targets.flatMap((file) =>
    (found.get(file) ?? []).map(
      ({ line, method }) =>
        `${file}:${line}: 后台页面直接用 ${method}() 显示时间。改用 features/admin/ui.tsx 的 formatDateTime（按后台时区显示「月-日 时:分」），只要日期用 formatDate；数字用 Intl.NumberFormat；提交给服务端的时间转换放进 .ts 模块（如 features/admin/time.ts 的 dateTimeInputToIso）`,
    ),
  )
}

function headProblemsOf(source) {
  // 后台文案的导入名：命名空间式（m、copy）与单条文案函数
  const namespaces = new Set()
  const functions = new Set()
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier))
      continue
    if (!ADMIN_IMPORT.test(statement.moduleSpecifier.text)) continue
    const clause = statement.importClause
    if (!clause || clause.isTypeOnly) continue
    if (clause.name) namespaces.add(clause.name.text)
    const bindings = clause.namedBindings
    if (bindings && ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text)
    else if (bindings && ts.isNamedImports(bindings))
      for (const element of bindings.elements) {
        if (element.isTypeOnly) continue
        const imported = (element.propertyName ?? element.name).text
        ;(imported === 'm' || imported === 'messages' ? namespaces : functions).add(
          element.name.text,
        )
      }
  }
  const problems = []
  const report = (node) => {
    const { line } = source.getLineAndCharacterOfPosition(node.getStart(source))
    problems.push({ line: line + 1, text: node.getText(source).slice(0, 80) })
  }
  const isCopyCall = (call) => {
    const callee = call.expression
    if (ts.isIdentifier(callee)) return functions.has(callee.text)
    return (
      ts.isPropertyAccessExpression(callee) &&
      ts.isIdentifier(callee.expression) &&
      namespaces.has(callee.expression.text)
    )
  }
  const inHead = (node) => {
    if (ts.isCallExpression(node) && isCopyCall(node)) report(node)
    else if (
      ts.isPropertyAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      /_COPY$/.test(node.expression.text)
    )
      report(node)
    node.forEachChild(inHead)
  }
  const visit = (node) => {
    if (
      (ts.isPropertyAssignment(node) || ts.isMethodDeclaration(node)) &&
      node.name &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'head'
    ) {
      node.forEachChild(inHead)
      return
    }
    node.forEachChild(visit)
  }
  visit(source)
  return problems
}

function defaultRead(root) {
  const cache = new Map()
  return (file) => {
    if (!cache.has(file)) cache.set(file, readFileSync(join(root, file), 'utf8'))
    return cache.get(file)
  }
}

function jsonFiles(dir) {
  return existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith('.json')) : []
}

function keysOf(path) {
  return Object.keys(JSON.parse(readFileSync(path, 'utf8'))).filter((key) => key !== '$schema')
}

/** 站点文案目录：apps/web/messages 与各插件的 messages */
function siteMessageDirs(root) {
  const dirs = [join(root, 'apps/web/messages')]
  const plugins = join(root, 'plugins')
  if (existsSync(plugins))
    for (const id of readdirSync(plugins)) dirs.push(join(plugins, id, 'messages'))
  return dirs.filter((dir) => existsSync(dir))
}

function adminMessageDirs(root) {
  const dirs = [join(root, 'apps/web/messages-admin')]
  const plugins = join(root, 'plugins')
  if (existsSync(plugins))
    for (const id of readdirSync(plugins)) dirs.push(join(plugins, id, 'messages-admin'))
  return dirs.filter((dir) => existsSync(dir))
}

export function checkMessages(root) {
  const problems = []
  for (const dir of siteMessageDirs(root)) {
    const target = relative(root, dir).replace(/messages$/, 'messages-admin')
    for (const locale of readdirSync(dir)) {
      for (const file of jsonFiles(join(dir, locale))) {
        const path = join(dir, locale, file)
        const keys = keysOf(path).filter((key) => key.startsWith('admin_'))
        if (keys.length)
          problems.push(
            `${relative(root, path)}: 站点文案里有后台文案键 ${keys.slice(0, 3).join(', ')}${keys.length > 3 ? ` 等 ${keys.length} 个` : ''}。后台文案搬到 ${target}/{en,zh}/，代码从 paraglide-admin 导入；站点页面要用的改成不带 admin_ 前缀的键`,
          )
      }
    }
  }
  for (const dir of adminMessageDirs(root)) {
    const rel = relative(root, dir)
    const files = new Set(ADMIN_LOCALES.flatMap((locale) => jsonFiles(join(dir, locale))))
    for (const file of files) {
      const keys = Object.fromEntries(
        ADMIN_LOCALES.map((locale) => {
          const path = join(dir, locale, file)
          return [locale, existsSync(path) ? new Set(keysOf(path)) : null]
        }),
      )
      for (const locale of ADMIN_LOCALES) {
        if (!keys[locale]) {
          problems.push(`${rel}/${locale}/${file}: 缺少文件。后台文案固定中英文，en 与 zh 要成对`)
          continue
        }
        const other = ADMIN_LOCALES.find((l) => l !== locale)
        if (!keys[other]) continue
        const missing = [...keys[other]].filter((key) => !keys[locale].has(key))
        if (missing.length)
          problems.push(
            `${rel}/${locale}/${file}: 缺少 ${missing.slice(0, 5).join(', ')}${missing.length > 5 ? ` 等 ${missing.length} 个` : ''}（${other} 里有）。后台文案的中英文要一一对应`,
          )
      }
    }
    for (const locale of ADMIN_LOCALES)
      for (const file of jsonFiles(join(dir, locale))) {
        const messages = JSON.parse(readFileSync(join(dir, locale, file), 'utf8'))
        for (const [key, value] of Object.entries(messages))
          if (key.includes('_col_') && typeof value === 'string' && /\bUTC\b/.test(value))
            problems.push(
              `${rel}/${locale}/${file}: 列名 ${key} 写了 UTC。后台列表时间经 formatDateTime 按 admin.timeZone 显示，去掉 UTC；该列确实按 UTC 显示时改用不带 _col_ 的键并在页面说明里写明`,
            )
      }
    for (const locale of readdirSync(dir))
      if (!ADMIN_LOCALES.includes(locale) && statSync(join(dir, locale)).isDirectory())
        problems.push(`${rel}/${locale}: 后台只有 en 与 zh 两种语言，删掉这个目录`)
  }
  return problems
}

export function checkAdminCopy(root) {
  const files = sourceFiles(root)
  return [
    ...checkImports(root, files),
    ...checkAdminHeads(files, defaultRead(root)),
    ...checkAdminTimes(root, files),
    ...checkMessages(root),
  ]
}

if (isMain(import.meta.url)) {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const problems = checkAdminCopy(root)
  if (problems.length) {
    console.error(`[check-admin-copy] ${problems.length} 处后台文案问题：`)
    for (const problem of problems) console.error(`  - ${problem}`)
    process.exit(1)
  }
  console.log('[check-admin-copy] 通过')
}

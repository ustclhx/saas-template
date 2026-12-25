#!/usr/bin/env node
// 核心代码（apps/*/src、packages/*/src）不许写死插件自有的页面与接口地址：停用插件后，运行时判断拦得住访问，
// 拦不住字面量进产物，而产物扫描只在 Nightly 的 create-project.verify 里跑。
// 插件地址由 plugins/*/routes 的文件名推出，去掉与核心路由共有的部分（/app/$slug、/api 等），不另抄清单；
// 停用的插件同样检查。注释也算：源码映射（.map）会把注释原样带进产物。只在 Worker 入口里判断、没有路由文件的地址推不出来，不在检查范围。
//
// 存量记在 check-plugin-paths.baseline.json（文件 → 插件地址 → 次数），只许减少：
//   node scripts/check-plugin-paths.mjs --shrink-baseline   把基线收到当前存量（不会放大）
//   node scripts/check-plugin-paths.mjs --freeze-baseline   首次采用（还没有基线文件）时按当前存量写基线；已有基线时拒绝
//   node scripts/check-plugin-paths.mjs --base <提交>        合并前对照目标提交的基线，逐项不得变大
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, sep } from 'node:path'
import * as ts from 'typescript/unstable/ast'
import { parseFiles } from './check-deps.mjs'
import { compare, countByText, grownEntries } from './check-test-copy.mjs'
import { isMain } from './lib/is-main.mjs'
import { loadPluginManifests, REPO_ROOT } from './plugins/plugins.mjs'
import { coreRoutePaths, pluginRoutePaths } from './plugins/route-paths.mjs'

const SCRIPT = 'scripts/check-plugin-paths.mjs'
const BASELINE = 'scripts/check-plugin-paths.baseline.json'
const DESCRIPTION =
  '核心代码写死插件地址的存量（文件 → 插件地址 → 次数）；只许减少：修掉后运行 node scripts/check-plugin-paths.mjs --shrink-baseline。新代码一处也不许有。'
/** 模板字符串里 ${…} 的占位 */
const HOLE = '\0'

const segmentsOf = (path) => path.split('/').slice(1)
const shapeOf = (segment) => segment.replace(/\{\$\w*\}|\$\w*/g, '$')

/**
 * 插件自有地址：同一插件的路由按第一个不与核心路由共有的固定段分组，取组内共同的开头（去掉末尾的参数段）。
 * 取共同开头而不停在第一段：/api/webhooks/media/$provider 是 media 的，/api/webhooks 不是。
 */
export function ownedPluginPaths(core, plugins) {
  const keyOf = (segments, end) => segments.slice(0, end).map(shapeOf).join('/')
  const shared = new Set()
  for (const path of core) {
    const segments = segmentsOf(path)
    for (let end = 1; end <= segments.length; end++) shared.add(keyOf(segments, end))
  }
  const owned = []
  for (const { plugin, routes } of plugins) {
    const groups = new Map()
    for (const route of routes) {
      const segments = segmentsOf(route)
      const own = segments.findIndex(
        (segment, i) => shapeOf(segment) !== '$' && !shared.has(keyOf(segments, i + 1)),
      )
      if (own === -1) continue
      const key = keyOf(segments, own + 1)
      const known = groups.get(key) ?? segments
      const differ = known.findIndex((segment, i) => segment !== segments[i])
      groups.set(key, differ === -1 ? known : known.slice(0, differ))
    }
    for (const segments of groups.values()) {
      while (shapeOf(segments.at(-1)) === '$') segments.pop()
      owned.push({ path: `/${segments.join('/')}`, plugin })
    }
  }
  return owned
}

/**
 * 地址从哪里开始：文字开头、非路径字符（引号、空格、^、${…}）、站点来源或语言前缀之后。
 * /blog/gallery 这类其他地址的中间段与 ../gallery/x.ts 这类模块路径不算。
 */
const START = '(?:^|[^\\w.$~%/-]|https?://[^/\\s]+|(?:^|[^\\w/])/[a-z]{2}(?:-[A-Za-z0-9]{2,8})?)'

function pathPattern(path) {
  const body = segmentsOf(path)
    .map((segment) =>
      segment
        .split(/\{\$\w*\}|\$\w*/)
        .map((text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        .join('[^/]+'),
    )
    .join('/')
  return new RegExp(`${START}/${body}(?![\\w-]|\\.\\w)`)
}

/** 源码里的文字：字符串、模板字符串（${…} 换成占位）、正则（\/ 还原成 /）与 JSX 文字；注释由 commentsOf 另取 */
function literalsOf(source) {
  const found = []
  const add = (node, text) => {
    const { line } = source.getLineAndCharacterOfPosition(node.getStart(source))
    found.push({ line: line + 1, text })
  }
  const visit = (node) => {
    if (ts.isTemplateExpression(node))
      add(node, [node.head.text, ...node.templateSpans.map((s) => s.literal.text)].join(HOLE))
    else if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isJsxText(node)
    )
      add(node, node.text)
    else if (ts.isRegularExpressionLiteral(node))
      add(node, node.text.slice(1).replace(/\\\//g, '/'))
    node.forEachChild(visit)
  }
  visit(source)
  return found
}

/** 注释逐行取出；字符串里的 // 也会取到，与同一行的字面量去重 */
function commentsOf(text) {
  return [...text.matchAll(/\/\*[\s\S]*?\*\/|\/\/.*/g)].flatMap((match) => {
    const start = text.slice(0, match.index).split('\n').length
    return match[0].split('\n').map((line, i) => ({ line: start + i, text: line }))
  })
}

/** 扫描源码（相对路径 → 内容），返回写死插件地址的位置；text 为插件地址 */
export function scanTexts(texts, owned) {
  const patterns = owned.map((entry) => ({ ...entry, pattern: pathPattern(entry.path) }))
  // 只解析可能命中的文件：地址最后一段的固定文字必然原样出现
  const words = owned.map(({ path }) => path.split('/').at(-1).split(/\{?\$/)[0])
  const candidates = Object.fromEntries(
    Object.entries(texts).filter(([, text]) => words.some((word) => text.includes(word))),
  )
  if (!Object.keys(candidates).length) return []
  const parsed = parseFiles(candidates, literalsOf)
  // 同一行同一地址只算一处
  const found = new Map()
  for (const [file, literals] of parsed)
    for (const { line, text } of [...literals, ...commentsOf(candidates[file])])
      for (const { path, plugin, pattern } of patterns)
        if (pattern.test(text))
          found.set(`${file}:${line}:${path}`, { file, line, text: path, plugin })
  return [...found.values()]
}

/** 核心源码：不含测试（按文件名，或导入测试框架的夹具）与生成文件 */
function coreSources(root) {
  const texts = {}
  for (const group of ['apps', 'packages'])
    for (const name of existsSync(join(root, group)) ? readdirSync(join(root, group)) : []) {
      const dir = `${group}/${name}/src`
      if (!existsSync(join(root, dir))) continue
      for (const entry of readdirSync(join(root, dir), { recursive: true })) {
        const file = `${dir}/${entry.split(sep).join('/')}`
        if (!/\.[cm]?[jt]sx?$/.test(file) || /\.(?:test|spec|gen)\.[cm]?[jt]sx?$/.test(file))
          continue
        if (/\/(?:node_modules|paraglide|paraglide-admin)\//.test(file)) continue
        const text = readFileSync(join(root, file), 'utf8')
        if (!/from ['"](?:vitest|node:test)['"]/.test(text)) texts[file] = text
      }
    }
  return texts
}

export async function scan(root) {
  const plugins = (await loadPluginManifests(root)).map((plugin) => ({
    plugin: plugin.manifest.id,
    routes: pluginRoutePaths(plugin),
  }))
  return scanTexts(coreSources(root), ownedPluginPaths(coreRoutePaths(root), plugins))
}

export function advice({ file, line, text, plugin }) {
  return (
    `${file}:${line}：核心代码写死了 ${plugin} 插件的地址 ${text}，停用插件后它仍会进产物。` +
    `把用到它的代码移到 plugins/${plugin}；核心必须知道时，由插件在 plugin.ts 清单或 web 入口声明、核心从生成的 plugins*.gen.ts 读取` +
    `（登录后回到的公开页用 signInReturnPaths，导航用 appNav）；写在注释里的换成文字说明，不写具体地址。见 docs/plugins.md「依赖边界」。`
  )
}

function readBaseline(root) {
  const path = join(root, BASELINE)
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')).files : undefined
}

const writeBaseline = (root, files) =>
  writeFileSync(
    join(root, BASELINE),
    `${JSON.stringify({ description: DESCRIPTION, files }, null, 2)}\n`,
  )

/** 目标提交的基线；目标还没有本检查（首次采用）时返回 null */
function baselineAt(root, ref) {
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' })
  try {
    git('rev-parse', '--verify', '--quiet', `${ref}^{commit}`)
  } catch {
    throw new Error(`读不到目标提交 ${ref}：请确认 checkout 拉取了完整历史（fetch-depth: 0）`)
  }
  const files = git('ls-tree', '--name-only', ref, '--', SCRIPT, BASELINE).split('\n')
  if (files.includes(BASELINE)) return JSON.parse(git('show', `${ref}:${BASELINE}`)).files
  return files.includes(SCRIPT) ? {} : null
}

/** 返回要报出的问题；空数组即通过 */
export async function run(root, args = []) {
  const frozen = readBaseline(root)
  const base = args.indexOf('--base')
  if (base !== -1) {
    const limit = baselineAt(root, args[base + 1] ?? '')
    if (!limit) return []
    return grownEntries(frozen ?? {}, limit).map(
      ({ file, text, before, count }) =>
        `${BASELINE}：${file} 的 ${text} 记了 ${count} 处，超过目标提交的 ${before} 处。基线只许减少，新写的地址按检查报错里的办法改。`,
    )
  }
  const hits = await scan(root)
  if (args.includes('--freeze-baseline')) {
    if (frozen)
      throw new Error(
        `${BASELINE} 已存在：冻结只在首次采用时用一次，修掉的用 --shrink-baseline 收紧`,
      )
    writeBaseline(root, countByText(hits))
    return []
  }
  const { over, stale, counts } = compare(hits, frozen ?? {})
  if (args.includes('--shrink-baseline') && frozen) {
    const files = {}
    for (const [file, paths] of Object.entries(frozen))
      for (const [path, count] of Object.entries(paths)) {
        const now = Math.min(count, counts[file]?.[path] ?? 0)
        if (now) files[file] = { ...files[file], [path]: now }
      }
    writeBaseline(root, files)
  } else if (stale.length)
    console.log(
      `插件地址基线里有 ${stale.length} 项已经修掉，可运行 node ${SCRIPT} --shrink-baseline 收紧。`,
    )
  return over.map(advice)
}

if (isMain(import.meta.url)) {
  try {
    const problems = await run(REPO_ROOT, process.argv.slice(2))
    for (const problem of problems) console.error(problem)
    if (problems.length) process.exitCode = 1
    else console.log('核心代码未新增写死的插件地址')
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  }
}

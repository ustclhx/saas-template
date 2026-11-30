#!/usr/bin/env node
// 核心运行时代码不得经 @saas/ai 引用媒体服务商注册表与适配器（#391、#529）。
// 关闭 media 插件的项目会把这些模块连同服务商主机（如 fal.media）打进产物，而产物扫描只在 Nightly 的
// create-project.verify 中运行。本检查在 PR CI（pnpm check:deps）中静态拦截：从核心文件引用的每个
// @saas/ai 值导出出发，按模块追踪 packages/ai 内的值导入，到达插件专用模块即报错。
// 类型导入在构建时擦除，不计入。服务商 ID、类型与配置判断用轻量的 media/catalog.ts。
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const ROOT = resolve(import.meta.dirname, '..')

/** 只供 media 插件与 jobs 使用的模块（相对 packages/ai/src） */
export const PLUGIN_ONLY_MODULES = [
  'media/registry.ts',
  'media/runtime.ts',
  'media/fal.ts',
  'media/kie.ts',
  'media/replicate.ts',
  'media/workers-ai.ts',
]

/** 核心运行时代码：插件经 *.gen.ts 接入，测试与生成文件不进产物 */
const CORE_DIRS = ['apps/web/src', 'apps/jobs/src']
const SKIP_DIRS = new Set(['node_modules', 'dist', '.wrangler', '.output'])

function walk(dir) {
  if (!existsSync(dir)) return []
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return SKIP_DIRS.has(name) ? [] : walk(path)
    return /\.(m|c)?[jt]sx?$/.test(name) ? [path] : []
  })
}

function isCoreFile(path) {
  return !/\.(test|spec)\.[cm]?[jt]sx?$/.test(path) && !/\.gen\.[cm]?[jt]sx?$/.test(path)
}

function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1')
}

/** 解析 `{ a, type B, c as d }`，返回值绑定的导入名（type 说明符除外） */
function valueNames(clause) {
  return clause
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part && !part.startsWith('type '))
    .map((part) => part.split(/\s+as\s+/)[0].trim())
}

/**
 * 模块的静态导入与再导出。返回值导入（跳过 `import type` 与全部为 type 的说明符）、
 * `export *` 来源、`export { a } from` 来源与本地导出名。
 */
export function parseModule(text) {
  const source = stripComments(text)
  const imports = []
  const reexportAll = []
  const reexportNamed = []
  const localExports = new Set()
  const importRe =
    /(^|\n)\s*import\s+(type\s+)?([\s\S]*?)\s+from\s+['"]([^'"]+)['"]|(^|\n)\s*import\s+['"]([^'"]+)['"]/g
  for (const match of source.matchAll(importRe)) {
    if (match[6]) {
      imports.push({ specifier: match[6], names: [] })
      continue
    }
    if (match[2]) continue
    const clause = match[3].trim()
    const braced = clause.match(/\{([\s\S]*)\}/)
    const names = braced ? valueNames(braced[1]) : []
    const defaultOrNamespace = clause
      .replace(/\{[\s\S]*\}/, '')
      .replace(/,/g, '')
      .trim()
    if (defaultOrNamespace) names.push(defaultOrNamespace.startsWith('*') ? '*' : 'default')
    if (names.length) imports.push({ specifier: match[4], names })
  }
  for (const match of source.matchAll(/export\s+\*\s+from\s+['"]([^'"]+)['"]/g))
    reexportAll.push(match[1])
  for (const match of source.matchAll(
    /export\s+(type\s+)?\{([\s\S]*?)\}\s+from\s+['"]([^'"]+)['"]/g,
  )) {
    if (match[1]) continue
    for (const part of match[2].split(',').map((item) => item.trim())) {
      if (!part || part.startsWith('type ')) continue
      const [from, as = from] = part.split(/\s+as\s+/).map((item) => item.trim())
      reexportNamed.push({ name: as, from, specifier: match[3] })
    }
  }
  for (const match of source.matchAll(
    /export\s+(?:declare\s+)?(?:async\s+)?(?:const|let|var|function\*?|class|enum)\s+([A-Za-z_$][\w$]*)/g,
  ))
    localExports.add(match[1])
  return { imports, reexportAll, reexportNamed, localExports }
}

/** 包内相对导入解析为文件；包外导入返回 null */
function resolveRelative(from, specifier) {
  if (!specifier.startsWith('.')) return null
  const base = resolve(dirname(from), specifier)
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts')])
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
  return null
}

export function createChecker({ root = ROOT, read = (path) => readFileSync(path, 'utf8') } = {}) {
  const aiRoot = join(root, 'packages/ai/src')
  const forbidden = new Set(PLUGIN_ONLY_MODULES.map((path) => join(aiRoot, path)))
  const cache = new Map()
  const parsed = (file) => {
    if (!cache.has(file)) cache.set(file, parseModule(read(file)))
    return cache.get(file)
  }

  /** 从桶文件找到导出名的定义模块 */
  function definingModule(file, name, seen = new Set()) {
    if (seen.has(file)) return null
    seen.add(file)
    const info = parsed(file)
    if (info.localExports.has(name)) return file
    for (const entry of info.reexportNamed)
      if (entry.name === name) {
        const target = resolveRelative(file, entry.specifier)
        return target ? (definingModule(target, entry.from, seen) ?? target) : null
      }
    for (const specifier of info.reexportAll) {
      const target = resolveRelative(file, specifier)
      const found = target && definingModule(target, name, seen)
      if (found) return found
    }
    return null
  }

  /** 模块按值导入链能到达的第一个插件专用模块，返回路径链 */
  function forbiddenChain(start) {
    const queue = [[start]]
    const seen = new Set([start])
    while (queue.length) {
      const chain = queue.shift()
      const file = chain.at(-1)
      if (forbidden.has(file)) return chain
      const info = parsed(file)
      const next = [
        ...info.imports.map((item) => item.specifier),
        ...info.reexportAll,
        ...info.reexportNamed.map((item) => item.specifier),
      ]
      for (const specifier of next) {
        const target = resolveRelative(file, specifier)
        if (target && !seen.has(target)) {
          seen.add(target)
          queue.push([...chain, target])
        }
      }
    }
    return null
  }

  const entries = {
    '@saas/ai': join(aiRoot, 'index.ts'),
    '@saas/ai/client': join(aiRoot, 'client.ts'),
  }

  /** 检查一个核心文件，返回违规说明 */
  function checkFile(file, text = read(file)) {
    const errors = []
    for (const item of parseModule(text).imports) {
      const entry = entries[item.specifier]
      if (!entry) continue
      for (const name of item.names) {
        const start = name === '*' ? entry : definingModule(entry, name)
        if (!start) continue
        const chain = forbiddenChain(start)
        if (chain)
          errors.push(
            `${relative(root, file)}: ${item.specifier} 的 ${name} 引入了插件专用模块（${chain
              .map((path) => relative(aiRoot, path))
              .join(' → ')}）`,
          )
      }
    }
    return errors
  }

  return { checkFile, definingModule, forbiddenChain }
}

export function checkMediaImports(root = ROOT) {
  const checker = createChecker({ root })
  return CORE_DIRS.flatMap((dir) => walk(join(root, dir)))
    .filter(isCoreFile)
    .flatMap((file) => checker.checkFile(file))
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const errors = checkMediaImports()
  if (errors.length) {
    console.error(
      [
        '核心代码引用了媒体服务商注册表或适配器，关闭 media 插件的项目会把它们打进产物：',
        ...errors.map((error) => `- ${error}`),
        '服务商 ID、类型与配置判断请用 @saas/ai 的 mediaProviderCatalog / getMediaProviderCatalogEntry（media/catalog.ts）。',
      ].join('\n'),
    )
    process.exit(1)
  }
  console.log('Media import check passed')
}

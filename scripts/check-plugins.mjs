import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { PLUGIN_ADMIN_MESSAGES_DIR, pluginsForTarget, resolvePlugins } from '@saas/config'
import { adminMatchProblems, adminSectionProblems } from '@saas/config/admin-sections'
import * as ts from 'typescript/unstable/ast'
import { parseFiles } from './check-deps.mjs'
import { isMain } from './lib/is-main.mjs'
import { loadPluginManifests, loadTemplateConfig, REPO_ROOT } from './plugins/plugins.mjs'
import { parseJsonc } from './production/check-wrangler-envs.mjs'

function checkManifestPaths(loaded) {
  const problems = []
  for (const { manifest, dir } of loaded) {
    const paths = [
      ...Object.entries(manifest.entries ?? {}).map(([kind, path]) => [
        `entries.${kind}`,
        path,
        'file',
      ]),
      ...(manifest.routes ? [['routes.dir', manifest.routes.dir, 'directory']] : []),
      ...(manifest.messages ? [['messages', manifest.messages, 'directory']] : []),
      ...(manifest.adminMessages ? [['adminMessages', manifest.adminMessages, 'directory']] : []),
    ]
    for (const [field, path, kind] of paths) {
      const info = statSync(join(dir, path), { throwIfNoEntry: false })
      const location = `plugins/${manifest.id}/plugin.ts: ${field} ${path}`
      if (!info) problems.push(`${location} does not exist`)
      else if (kind === 'file' ? !info.isFile() : !info.isDirectory())
        problems.push(`${location} must be a ${kind}`)
    }
    // 有后台文案目录却没声明时，构建不编译它，后台页面取不到这些文案
    if (
      !manifest.adminMessages &&
      statSync(join(dir, PLUGIN_ADMIN_MESSAGES_DIR), { throwIfNoEntry: false })?.isDirectory()
    )
      problems.push(
        `plugins/${manifest.id}/plugin.ts: has ${PLUGIN_ADMIN_MESSAGES_DIR}/ but does not declare adminMessages: '${PLUGIN_ADMIN_MESSAGES_DIR}'`,
      )
  }
  return problems
}

function wranglerBindings(env) {
  const sections = {
    ai: env.ai ? [env.ai] : [],
    durable_object: env.durable_objects?.bindings ?? [],
    hyperdrive: env.hyperdrive ?? [],
    kv: env.kv_namespaces ?? [],
    queue: env.queues?.producers ?? [],
    r2: env.r2_buckets ?? [],
    rate_limit: env.ratelimits ?? [],
    service: env.services ?? [],
    workflow: env.workflows ?? [],
  }
  return Object.entries(sections).flatMap(([kind, bindings]) =>
    bindings.map((binding) => ({
      kind,
      name: kind === 'durable_object' || kind === 'rate_limit' ? binding.name : binding.binding,
      className: binding.class_name,
      // 有 script_name 的 Durable Object / Workflow 绑定指向别的 Worker 导出的类，本 Worker 不导出
      scriptName: binding.script_name,
    })),
  )
}

function pluginClassOwners(loaded) {
  const owners = new Map()
  for (const { manifest } of loaded) {
    for (const binding of [...(manifest.bindings?.web ?? []), ...(manifest.bindings?.jobs ?? [])]) {
      if (!binding.className) continue
      const key = `${binding.kind}:${binding.className}`
      if (!owners.has(key)) owners.set(key, new Set())
      owners.get(key).add(manifest.id)
    }
  }
  return owners
}

const literal = (node) =>
  node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : null

/** 模块的值导出名（class / const / function、export { a as b }）与 `export * from` 的相对路径；只看语法，不解析类型 */
function readExports(source) {
  const found = { names: [], stars: [] }
  for (const node of source.statements) {
    if (ts.isExportDeclaration(node)) {
      if (node.isTypeOnly) continue
      if (!node.exportClause) {
        if (node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier))
          found.stars.push(node.moduleSpecifier.text)
      } else if (ts.isNamedExports(node.exportClause))
        for (const element of node.exportClause.elements)
          if (!element.isTypeOnly) found.names.push(element.name.text)
      continue
    }
    if (!node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)) continue
    if ((ts.isClassDeclaration(node) || ts.isFunctionDeclaration(node)) && node.name)
      found.names.push(node.name.text)
    else if (ts.isVariableStatement(node))
      for (const declaration of node.declarationList.declarations)
        if (ts.isIdentifier(declaration.name)) found.names.push(declaration.name.text)
  }
  return found
}

/** 插件入口文件的值导出名，跟随插件目录内的相对 `export *`（文件不存在时 checkManifestPaths 已报出） */
function exportedNames(dir, file) {
  const names = new Set()
  const seen = new Set()
  const pending = [file]
  while (pending.length > 0) {
    const current = pending.pop()
    const path = join(dir, current)
    if (seen.has(current) || !statSync(path, { throwIfNoEntry: false })?.isFile()) continue
    seen.add(current)
    const found = parseFiles({ [current]: readFileSync(path, 'utf8') }, readExports).get(current)
    for (const name of found.names) names.add(name)
    for (const specifier of found.stars)
      if (specifier.startsWith('.'))
        pending.push(
          relative(dir, resolve(dirname(path), specifier))
            .split('\\')
            .join('/'),
        )
  }
  return names
}

/** 本 Worker 导出类的入口：web 为 workerExports（Web Worker 入口启动时原样导出），jobs 为 jobs 入口 */
const CLASS_ENTRY = { web: 'workerExports', jobs: 'jobs' }

/**
 * 本地（没有 script_name）的 Durable Object / Workflow 绑定：类必须从对应入口导出，否则部署时 wrangler 找不到类。
 * web 的类留在 worker 入口时不会被导出（worker 入口到首个动态请求才加载），提示移到 workerExports。
 */
function checkLocalClassExports(app, plugin, declared, binding, cache) {
  const { manifest, dir } = plugin
  const kind = CLASS_ENTRY[app]
  const entry = manifest.entries?.[kind]
  const names = (file) => {
    const key = `${manifest.id}:${file}`
    if (!cache.has(key)) cache.set(key, exportedNames(dir, file))
    return cache.get(key)
  }
  if (entry && names(entry).has(declared.className)) return null
  const location = `plugins/${manifest.id}/plugin.ts: ${app} ${declared.kind} binding ${binding.name} is local (no script_name)`
  const worker = app === 'web' && manifest.entries?.worker
  if (worker && names(worker).has(declared.className))
    return `${location}, but ${declared.className} is exported from entries.worker (${worker}), which the web Worker entry no longer exports; move the class export into entries.workerExports`
  return `${location}, but ${declared.className} is not exported from entries.${kind}${entry ? ` (${entry})` : ' (not declared)'}; export the class there, or set script_name if another Worker exports it`
}

/** 读 web 入口里 adminNav 的 section / to / matches 与 adminSections 的 id（按语法树，只认字面量） */
function readAdminSections(source) {
  const found = { nav: [], sections: [], dynamic: [] }
  const visit = (node) => {
    if (
      ts.isPropertyAssignment(node) &&
      ts.isIdentifier(node.name) &&
      (node.name.text === 'adminNav' || node.name.text === 'adminSections') &&
      ts.isArrayLiteralExpression(node.initializer)
    ) {
      const nav = node.name.text === 'adminNav'
      for (const element of node.initializer.elements) {
        if (!ts.isObjectLiteralExpression(element)) {
          found.dynamic.push(node.name.text)
          continue
        }
        const props = new Map()
        for (const prop of element.properties)
          if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name))
            props.set(prop.name.text, prop.initializer)
        const key = nav ? 'section' : 'id'
        const value = literal(props.get(key))
        if (value === null) found.dynamic.push(`${node.name.text}.${key}`)
        else if (nav) {
          const item = { to: literal(props.get('to')) ?? '?', section: value }
          const matches = props.get('matches')
          if (matches && !ts.isArrayLiteralExpression(matches))
            found.dynamic.push('adminNav.matches')
          else if (matches) {
            item.matches = []
            for (const prefix of matches.elements) {
              const text = literal(prefix)
              if (text === null) found.dynamic.push('adminNav.matches')
              else item.matches.push(text)
            }
          }
          found.nav.push(item)
        } else found.sections.push(value)
      }
      return
    }
    node.forEachChild(visit)
  }
  visit(source)
  return found
}

/** 核心后台页面地址（apps/web/src/routes/admin 的文件路由，不含带参数的详情页） */
function coreAdminAddresses(root) {
  const dir = join(root, 'apps/web/src/routes/admin')
  if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return []
  const addresses = new Set()
  for (const file of readdirSync(dir, { recursive: true })) {
    if (!/\.tsx?$/.test(file) || file.includes('$')) continue
    const segments = file.replace(/\.tsx?$/, '').split(/[/.]/)
    if (['index', 'route'].includes(segments.at(-1))) segments.pop()
    addresses.add(['/admin', ...segments].join('/'))
  }
  return [...addresses]
}

/** 启用插件的后台菜单栏目（admin-charts-console 决策 6）：与 web 扩展单测同一规则 */
function checkAdminSections(root, included) {
  const files = {}
  for (const { manifest } of included) {
    const web = manifest.entries?.web
    // 入口文件不存在时 checkManifestPaths 已报出
    const path = web && join(root, 'plugins', manifest.id, web)
    if (path && statSync(path, { throwIfNoEntry: false })?.isFile())
      files[`plugins/${manifest.id}/${web}`] = readFileSync(path, 'utf8')
  }
  const parsed = parseFiles(files, readAdminSections)
  const nav = []
  const sections = []
  const problems = []
  for (const { manifest } of included) {
    const web = manifest.entries?.web
    const found = web && parsed.get(`plugins/${manifest.id}/${web}`)
    if (!found) continue
    nav.push(...found.nav.map((item) => ({ plugin: manifest.id, ...item })))
    sections.push(...found.sections.map((id) => ({ plugin: manifest.id, id })))
    for (const field of found.dynamic)
      problems.push(
        `plugins/${manifest.id}/${web}: ${field} 须写字符串字面量，插件检查才能核对栏目`,
      )
  }
  return [
    ...problems,
    ...adminSectionProblems({ nav, sections }),
    ...adminMatchProblems({ core: coreAdminAddresses(root), nav }),
  ]
}

export async function checkPlugins(root = REPO_ROOT) {
  const [config, loaded] = await Promise.all([loadTemplateConfig(root), loadPluginManifests(root)])
  const resolved = resolvePlugins(
    config,
    loaded.map(({ manifest }) => manifest),
  )
  const { included } = pluginsForTarget(resolved, 'cloudflare')
  const enabled = new Set(included.map(({ manifest }) => manifest.id))
  const owners = pluginClassOwners(loaded)
  const problems = [...checkManifestPaths(loaded), ...checkAdminSections(root, included)]
  const classProblems = new Set()
  const exportsCache = new Map()
  const dirs = new Map(loaded.map(({ manifest, dir }) => [manifest.id, dir]))

  for (const app of ['web', 'jobs']) {
    const file = `apps/${app}/wrangler.jsonc`
    const wrangler = parseJsonc(readFileSync(join(root, file), 'utf8'))
    // 顶层与 production 必查；其余只查实际存在的环境（新项目不带预发，drop-derived-staging D8）
    const { staging, production = {}, ...other } = wrangler.env ?? {}
    const environments = [
      ['top-level', wrangler],
      ...(staging ? [['env.staging', staging]] : []),
      ['env.production', production],
      ...Object.entries(other).map(([name, env]) => [`env.${name}`, env]),
    ]
    for (const [environment, env] of environments) {
      const bindings = wranglerBindings(env)
      const location = `${file} ${environment}`
      for (const { manifest } of included) {
        for (const declared of manifest.bindings?.[app] ?? []) {
          const matches = bindings.filter(({ name }) => name === declared.name)
          const label = `${location}: plugin ${manifest.id} binding ${declared.name}`
          if (matches.length === 0 && !declared.optional)
            problems.push(`${label} is missing (expected ${declared.kind})`)
          for (const binding of matches) {
            if (binding.kind !== declared.kind)
              problems.push(`${label} has kind ${binding.kind}, expected ${declared.kind}`)
            else if (declared.className && binding.className !== declared.className)
              problems.push(
                `${label} references ${binding.className ?? 'no class'}, expected ${declared.className}`,
              )
            else if (declared.className && !binding.scriptName) {
              const problem = checkLocalClassExports(
                app,
                { manifest, dir: dirs.get(manifest.id) },
                declared,
                binding,
                exportsCache,
              )
              if (problem) classProblems.add(problem)
            }
          }
        }
      }
      // 跨 Worker 绑定可以改名，按实际引用的类标识所属插件。
      for (const { name, kind, className } of bindings) {
        const plugins = owners.get(`${kind}:${className}`)
        if (plugins && ![...plugins].some((id) => enabled.has(id)))
          problems.push(
            `${location}: remove ${kind} binding ${name} (${className} belongs to disabled plugin ${[...plugins].join(', ')})`,
          )
      }
    }
  }
  return [...problems, ...classProblems]
}

if (isMain(import.meta.url)) {
  try {
    const problems = await checkPlugins()
    for (const problem of problems) console.error(problem)
    if (problems.length) process.exitCode = 1
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  }
}

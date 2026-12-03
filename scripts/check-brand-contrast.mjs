#!/usr/bin/env node
// 品牌层对比度检查（openspec add-brand-contrast-check）：把 apps/web/src/styles/brand.css 与基线、当前主题预设
// 按浏览器的层叠规则合并后，逐范围（全局与每个站点的浅色、深色）检查与预设测试相同的对比度组合。组合与计算在
// packages/ui/tools/contrast.mjs，预设测试与本检查同源。规则说明见 docs/design-system.md §9.2。
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  badgeColorsFromSource,
  block,
  checks,
  splitTopLevel,
  statusTonesFromSource,
  stripComments,
} from '../packages/ui/tools/contrast.mjs'
import { isMain } from './lib/is-main.mjs'

const ROOT = resolve(import.meta.dirname, '..')
const BRAND = 'apps/web/src/styles/brand.css'
const LOCAL_ALLOW = 'scripts/check-ui.allow.local.json'
const PRESETS = ['neutral', 'blue', 'violet', 'green']
// 屏幕上总是生效的媒体查询；只在打印时生效的规则列入摘要；其余条件（含 prefers-color-scheme）无法归入范围
const SCREEN_MEDIA = new Set(['', 'all', 'screen', 'only screen', 'not print'])
const PRINT_MEDIA = new Set(['print', 'only print'])
// app.css 先导入 tailwindcss，它按此顺序声明层；基线与预设在 base 层，brand.css 新声明的层排在其后
const TAILWIND_LAYERS = ['theme', 'base', 'components', 'utilities']
// @import 顺着读取的最大层数（brand.css 为第 1 层）与单个被导入文件的大小上限
const MAX_IMPORT_DEPTH = 8
const MAX_IMPORT_BYTES = 1024 * 1024

/** 比值截断到两位小数显示，避免「3.00:1 却不达标」 */
export const formatRatio = (/** @type {number} */ ratio) =>
  (Math.floor(ratio * 100) / 100).toFixed(2)

/**
 * 规则体中的自定义属性声明（保留 !important 标记）
 * @param {string} body
 */
function customProperties(body) {
  return splitTopLevel(body, ';')
    .map((decl) => /^(--[\w-]+)\s*:\s*([\s\S]+)$/.exec(decl))
    .filter((m) => m !== null)
    .map((m) => {
      const raw = /** @type {string} */ (m[2]).replace(/\s+/g, ' ').trim()
      const important = /!\s*important$/i.test(raw)
      return {
        name: /** @type {string} */ (m[1]),
        value: raw.replace(/!\s*important$/i, '').trim(),
        important,
      }
    })
}

/**
 * 解析 @import 语句：`@import <url> [layer | layer(name)] [supports(…)] [媒体查询]`
 * @param {string} statement
 * @returns {{ url: string, layer: string | null | undefined, supports: string | null, media: string } | null}
 * layer 为 undefined 表示不分层，null 表示匿名层
 */
export function parseImport(statement) {
  const m =
    /^@import\s+(?:url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s]*))\s*\)|"([^"]*)"|'([^']*)')\s*([\s\S]*)$/i.exec(
      statement,
    )
  if (!m) return null
  const url = m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5] ?? ''
  let rest = (m[6] ?? '').trim()
  /** @type {string | null | undefined} */
  let layer
  const layerMatch = /^layer(?:\(\s*([^)]*?)\s*\))?(?=\s|$)/i.exec(rest)
  if (layerMatch) {
    layer = layerMatch[1] || null
    rest = rest.slice(layerMatch[0].length).trim()
  }
  let supports = null
  if (/^supports\(/i.test(rest)) {
    let depth = 0
    for (let i = 'supports'.length; i < rest.length; i++) {
      if (rest[i] === '(') depth++
      else if (rest[i] === ')' && --depth === 0) {
        supports = rest.slice('supports'.length, i + 1)
        rest = rest.slice(i + 1).trim()
        break
      }
    }
  }
  return { url, layer, supports, media: rest }
}

/**
 * 按大括号遍历 CSS，返回声明了自定义属性的样式规则（含外层 at-rule 与样式规则、所在文件）、层的顺序、
 * @import 语句与导入问题。同一仓库内的相对路径 @import 顺着读取（导入时的 layer、supports 与媒体条件作为外层上下文），
 * 外部 URL、绝对路径、越出仓库根、读不到的文件、循环导入与超过深度的导入记入 problems。
 * 层按 CSS Cascade Layers 规则排序：同级的层按首次出现排序，子层排在父层自身（未分层）声明之前。
 * @param {string} css
 * @param {string[]} [predeclared] 在本文件之前已声明的顶层层（app.css 先导入 tailwindcss）
 * @param {{ path?: string, root?: string, file?: string }} [options] path 为本文件的绝对路径，root 为仓库根，
 *   file 为报告中的文件名（仓库相对路径）；未给出 path 或 root 时 @import 无法读取，记入 problems
 */
export function parseCss(css, predeclared = [], { path, root, file = BRAND } = {}) {
  /** @type {{ selector: string, decls: ReturnType<typeof customProperties>, context: string[], layer: string | null, order: number, file: string }[]} */
  const rules = []
  /** @type {{ file: string, statement: string }[]} */
  const imports = []
  /** @type {{ file: string, statement: string, message: string }[]} */
  const problems = []
  /** 顺着读取的导入文件（相对仓库根） @type {string[]} */
  const imported = []
  /** @type {Map<string, string[]>} 层的完整名（a.b）→ 子层完整名（按首次出现），'' 为顶层 */
  const tree = new Map([['', []]])
  let anonymous = 0
  /** 声明层及其所有祖先（`@layer a.b` 同时声明 a） @param {string} full */
  const declareLayer = (full) => {
    const parts = full.split('.')
    for (let i = 0; i < parts.length; i++) {
      const parent = parts.slice(0, i).join('.')
      const name = parts.slice(0, i + 1).join('.')
      const children = tree.get(parent) ?? []
      tree.set(parent, children)
      if (!children.includes(name)) children.push(name)
      if (!tree.has(name)) tree.set(name, [])
    }
  }
  for (const name of predeclared) declareLayer(name)
  /** @param {string | null} parent @param {string} name */
  const qualify = (parent, name) => (parent ? `${parent}.${name}` : name)

  /**
   * @param {string} source
   * @param {{ file: string, path?: string, chain: string[], layer: string | null, context: string[] }} at
   */
  const walk = (source, at) => {
    const text = stripComments(source)
    /** @type {{ prelude: string, start: number, layer: string | null }[]} */
    const stack = []
    let start = 0
    // @import 须位于其他规则之前（@charset 与 @layer 语句除外），否则浏览器忽略
    let importsAllowed = true
    const inStyleRule = () => stack.length > 0 && !stack.at(-1)?.prelude.startsWith('@')
    const currentLayer = () => stack.at(-1)?.layer ?? at.layer
    for (let i = 0; i < text.length; i++) {
      const ch = text[i]
      if (ch === ';' && !inStyleRule()) {
        // 顶层或 at-rule 块内的语句：记录 `@layer a, b;` 的层顺序与 `@import`
        const statement = text.slice(start, i).replace(/\s+/g, ' ').trim()
        const names = /^@layer\s+([\s\S]+)$/i.exec(statement)?.[1]
        if (names)
          for (const name of names.split(',')) declareLayer(qualify(currentLayer(), name.trim()))
        if (/^@import\b/i.test(statement)) {
          imports.push({ file: at.file, statement })
          if (stack.length > 0 || !importsAllowed) {
            problems.push({
              file: at.file,
              statement,
              message: '@import 须写在文件开头、其他规则之前，否则浏览器会忽略它',
            })
          } else follow(statement, at)
        } else if (statement && !/^@(layer|charset)\b/i.test(statement)) importsAllowed = false
        start = i + 1
      } else if (ch === '{') {
        const prelude = (text.slice(start, i).split(';').at(-1) ?? '').replace(/\s+/g, ' ').trim()
        let layer = currentLayer()
        const layerName = /^@layer\b\s*(.*)$/i.exec(prelude)
        if (layerName) {
          layer = qualify(layer, layerName[1]?.trim() || `<匿名层 ${++anonymous}>`)
          declareLayer(layer)
        }
        stack.push({ prelude, start: i + 1, layer })
        importsAllowed = false
        start = i + 1
      } else if (ch === '}') {
        const open = stack.pop()
        if (open && !open.prelude.startsWith('@')) {
          // 只取本层声明；嵌套规则单独记录（其外层样式规则进入 context）
          const body = text.slice(open.start, i).replace(/[^{};]*\{[\s\S]*\}/g, '')
          const decls = customProperties(body)
          if (decls.length > 0) {
            rules.push({
              selector: open.prelude,
              decls,
              context: [...at.context, ...stack.map((s) => s.prelude)],
              layer: open.layer,
              order: rules.length,
              file: at.file,
            })
          }
        }
        start = i + 1
      }
    }
  }

  /**
   * 顺着读取同一仓库内的相对路径导入；导入时的 layer、supports 与媒体条件成为被导入文件的外层上下文
   * @param {string} statement
   * @param {{ file: string, path?: string, chain: string[], layer: string | null, context: string[] }} from
   */
  const follow = (statement, from) => {
    const fail = (/** @type {string} */ message) =>
      problems.push({ file: from.file, statement, message })
    const parsed = parseImport(statement)
    if (!parsed) return fail('无法解析的 @import 语句')
    const url = parsed.url.replace(/[?#].*$/, '')
    if (/^(?:[a-z][\w+.-]*:|\/\/)/i.test(parsed.url)) {
      return fail('外部地址的导入不会被检查')
    }
    if (isAbsolute(url) || url.startsWith('/')) return fail('绝对路径的导入不会被检查')
    if (!from.path || !root || !realRoot) return fail('无法确定导入文件的位置')
    const target = resolve(dirname(from.path), url)
    if (!inside(root, target)) return fail('导入的文件在仓库之外')
    const label = relative(root, target).split(sep).join('/')
    // 越界按真实路径判断：仓库内的符号链接可能指向仓库之外
    let real
    try {
      real = realpathSync(target)
    } catch {
      return fail(`读不到导入的文件 ${label}`)
    }
    if (!inside(realRoot, real)) return fail(`导入的文件 ${label} 经符号链接指向仓库之外`)
    if (from.chain.includes(real)) {
      const cycle = [...from.chain, real].map((p) => relative(realRoot, p).split(sep).join('/'))
      return fail(`循环导入：${cycle.join(' → ')}`)
    }
    if (from.chain.length >= MAX_IMPORT_DEPTH) {
      return fail(`导入层级超过 ${MAX_IMPORT_DEPTH} 层`)
    }
    let source
    try {
      const size = statSync(real).size
      if (size > MAX_IMPORT_BYTES) {
        return fail(`导入的文件 ${label} 超过 ${MAX_IMPORT_BYTES / 1024 / 1024} MB（${size} 字节）`)
      }
      source = readFileSync(real, 'utf8')
    } catch {
      return fail(`读不到导入的文件 ${label}`)
    }
    let layer = from.layer
    if (parsed.layer !== undefined) {
      layer = qualify(layer, parsed.layer ?? `<匿名层 ${++anonymous}>`)
      declareLayer(layer)
    }
    const context = [...from.context]
    if (parsed.supports) context.push(`@supports ${parsed.supports}`)
    if (parsed.media) context.push(`@media ${parsed.media}`)
    if (!imported.includes(label)) imported.push(label)
    walk(source, { file: label, path: target, chain: [...from.chain, real], layer, context })
  }

  /** @param {string} base @param {string} target */
  const inside = (base, target) => {
    const rel = relative(base, target)
    return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
  }
  /** 真实路径；读不到时返回 null @param {string | undefined} p */
  const realOrNull = (p) => {
    if (!p) return null
    try {
      return realpathSync(p)
    } catch {
      return null
    }
  }
  const realRoot = realOrNull(root)
  const realPath = realOrNull(path)
  walk(css, { file, path, chain: realPath ? [realPath] : [], layer: null, context: [] })
  // 后序遍历：子层先于父层自身的声明，未分层的声明在所有层之后
  /** @type {string[]} */
  const layers = []
  /** @param {string} name */
  const visit = (name) => {
    for (const child of tree.get(name) ?? []) visit(child)
    if (name) layers.push(name)
  }
  visit('')
  return { rules, layers, imports, problems, imported }
}

/**
 * 选择器优先级（ids*10000 + classes*100 + types）：`:where()` 计 0，`:is()` / `:not()` / `:has()` 取参数中的最大值
 * @param {string} selector
 * @returns {number}
 */
export function specificityOf(selector) {
  let total = 0
  const re =
    /(::?)([\w-]+)(\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\))?|\.[\w-]+|\[[^\]]*\]|#[\w-]+|\*|[a-z][\w-]*/gi
  for (const m of selector.matchAll(re)) {
    const [token, colons, name = '', args] = m
    if (token.startsWith('#')) total += 10000
    else if (token.startsWith('.') || token.startsWith('[')) total += 100
    else if (token === '*') total += 0
    else if (colons === '::') total += 1
    else if (colons === ':') {
      const fn = name.toLowerCase()
      if (fn === 'where') continue
      if (['is', 'matches', 'not', 'has', '-webkit-any'].includes(fn) && args) {
        total += Math.max(
          0,
          ...splitTopLevel(args.slice(1, -1), ',').map((arg) => specificityOf(arg)),
        )
      } else total += 100
    } else total += 1
  }
  return total
}

/** 找到选择器中第一个 :is() / :where() / :matches()，返回其位置与参数 */
function findIsWhere(/** @type {string} */ s) {
  const m = /:(is|where|matches|-webkit-any)\(/i.exec(s)
  if (!m) return null
  let depth = 0
  for (let i = m.index + m[0].length - 1; i < s.length; i++) {
    if (s[i] === '(') depth++
    else if (s[i] === ')' && --depth === 0) {
      return { start: m.index, end: i + 1, args: s.slice(m.index + m[0].length, i) }
    }
  }
  return null
}

/**
 * 选择器分类：
 * - scope：可归入检查范围（`:root` / `html`、`.dark`、`[data-site]`、`[data-site="x"]` 的组合）
 * - local：局部作用域（带组合符，或不作用于根元素的类、属性选择器），列入摘要；
 *   bare 表示不带组合符的单个类或属性选择器（可能直接挂在 html 上做主题切换）
 * - lang：带 `:lang()` 的语言条件，列入摘要
 * - unsupported：作用于根元素或 body、但带有不认识的条件（如 `[data-theme]`），检查失败
 * `:is()` / `:where()` 按参数逐项展开分类：都归入范围时取覆盖其余各项的那一项，优先级按原选择器计算；
 * 根元素与其他元素混在一起或无法确定范围时按 unsupported。
 * @param {string} selector
 * @returns {{ kind: 'scope', dark: boolean, site: string | null | undefined, specificity: number } | { kind: 'local', bare: boolean } | { kind: 'lang' } | { kind: 'unsupported', reason: string }}
 */
export function classifySelector(selector) {
  const s = selector.trim()
  const found = findIsWhere(s)
  if (!found) return classifyPlain(s)
  const options = splitTopLevel(found.args, ',')
    .filter(Boolean)
    .map((arg) => classifySelector(s.slice(0, found.start) + arg + s.slice(found.end)))
  const unsupported = options.find((o) => o.kind === 'unsupported')
  if (unsupported) return unsupported
  const scopes = options.filter((o) => o.kind === 'scope')
  if (scopes.length === 0) {
    return options.some((o) => o.kind === 'lang')
      ? { kind: 'lang' }
      : { kind: 'local', bare: options.every((o) => o.kind === 'local' && o.bare) }
  }
  if (scopes.length !== options.length) {
    return { kind: 'unsupported', reason: `${s} 同时匹配根元素与其他元素，请拆成两条规则` }
  }
  // 根元素匹配任一项即生效：取条件最少、覆盖其余各项的那一项
  /** @param {{ dark: boolean, site: string | null | undefined }} x @param {{ dark: boolean, site: string | null | undefined }} y */
  const covers = (x, y) =>
    (!x.dark || y.dark) &&
    (x.site === undefined || (x.site === null && y.site !== undefined) || x.site === y.site)
  const widest = scopes.find((x) => scopes.every((y) => covers(x, y)))
  if (!widest) return { kind: 'unsupported', reason: `无法确定 ${s} 的范围，请拆成多条规则` }
  return { ...widest, specificity: specificityOf(s) }
}

/** 不含 :is() / :where() 的选择器分类，见 classifySelector @param {string} selector */
function classifyPlain(selector) {
  const s = selector.trim()
  if (/:lang\(/i.test(s)) return { kind: 'lang' }
  // 去掉括号与方括号内的内容后再找组合符
  const flat = s.replace(/\[[^\]]*\]/g, '[]').replace(/\([^)]*\)/g, '()')
  if (/[\s>+~]/.test(flat.trim())) return { kind: 'local', bare: false }
  const tokens =
    s.match(
      /::?[\w-]+(?:\([^)]*\))?|\.[\w-]+|\[\s*[\w-]+\s*(?:[~|^$*]?=\s*(?:"[^"]*"|'[^']*'|[^\]\s]+)\s*)?\]|#[\w-]+|\*|[a-z][\w-]*/gi,
    ) ?? []
  if (tokens.join('') !== s) return { kind: 'unsupported', reason: '选择器无法解析' }
  const lower = tokens.map((t) => t.toLowerCase())
  const isRoot = (/** @type {string} */ t) => t === ':root' || t === 'html'
  const isSite = (/** @type {string} */ t) => /^\[\s*data-site\s*(?:=|\])/.test(t)
  const known = (/** @type {string} */ t) => isRoot(t) || t === '.dark' || isSite(t)
  const roots = lower.filter(isRoot).length
  if (lower.every(known) && lower.length > 0) {
    const site = tokens.find(isSite)
    if (
      roots > 1 ||
      lower.filter((t) => t === '.dark').length > 1 ||
      tokens.filter(isSite).length > 1
    )
      return { kind: 'unsupported', reason: '重复的根元素、.dark 或 data-site 条件' }
    if (site && /^\[\s*data-site\s*[~|^$*]=/.test(site))
      return { kind: 'unsupported', reason: 'data-site 只支持存在与等值匹配' }
    return {
      kind: 'scope',
      dark: lower.includes('.dark'),
      site:
        site === undefined
          ? undefined
          : (/=\s*["']?([^"'\]]+?)["']?\s*\]$/.exec(site)?.[1] ?? null),
      specificity: specificityOf(s),
    }
  }
  if (roots > 0 || lower.includes('body')) {
    return {
      kind: 'unsupported',
      reason: `根元素上的条件 ${tokens.filter((t) => !known(t.toLowerCase())).join('')} 无法归入范围`,
    }
  }
  return { kind: 'local', bare: lower.every((t) => /^[.[]/.test(t)) }
}

/**
 * 外层 at-rule 与嵌套的分类：apply（屏幕生效）、print（只在打印时生效）、local（@scope）、
 * conditional（其他条件，如 prefers-color-scheme、min-width、@container）、nested（CSS 嵌套）
 * @param {string[]} context
 */
export function classifyContext(context) {
  let result = 'apply'
  for (const prelude of context) {
    if (!prelude.startsWith('@')) {
      // 嵌套在局部选择器中的规则仍是局部的；嵌套在根元素选择器中的写法不支持
      const parents = splitTopLevel(prelude, ',').map((s) => classifySelector(s).kind)
      if (parents.every((kind) => kind === 'local' || kind === 'lang')) return { kind: 'local' }
      return { kind: 'nested', reason: 'CSS 嵌套规则' }
    }
    const [, name = '', query = ''] = /^@([\w-]+)\s*([\s\S]*)$/.exec(prelude) ?? []
    const at = name.toLowerCase()
    if (at === 'layer' || at === 'supports') continue
    if (at === 'scope') return { kind: 'local' }
    if (at === 'media') {
      const q = query.trim().toLowerCase().replace(/\s+/g, ' ')
      if (SCREEN_MEDIA.has(q)) continue
      if (PRINT_MEDIA.has(q)) {
        result = 'print'
        continue
      }
      return {
        kind: 'conditional',
        reason: /prefers-color-scheme/.test(q)
          ? '深色请用 .dark（由 themeInitScript 按用户选择写入），不要用 prefers-color-scheme'
          : `媒体查询 ${q} 只在部分条件下生效`,
      }
    }
    return { kind: 'conditional', reason: `@${at} 只在部分条件下生效` }
  }
  return { kind: result }
}

/**
 * 读取 template.config.ts 的 ui.preset（直接导入配置对象，与 scripts/plugins/plugins.mjs 相同）；缺省为 neutral
 * @param {string} root
 */
export async function presetOf(root) {
  const path = join(root, 'template.config.ts')
  if (!existsSync(path)) return 'neutral'
  let config
  try {
    config = (await import(pathToFileURL(path).href)).default
  } catch (error) {
    throw new Error(
      `无法读取 template.config.ts：${error instanceof Error ? error.message : error}`,
    )
  }
  const preset = config?.ui?.preset
  if (preset === undefined) return 'neutral'
  if (typeof preset !== 'string' || !PRESETS.includes(preset)) {
    throw new Error(
      `template.config.ts 的 ui.preset 必须是 ${PRESETS.join(' | ')}，当前为 ${JSON.stringify(preset)}`,
    )
  }
  return preset
}

/** @param {string} root */
function readExceptions(root) {
  const template = join(root, 'scripts/check-ui.allow.json')
  if (existsSync(template) && JSON.parse(readFileSync(template, 'utf8')).brandContrast) {
    throw new Error('scripts/check-ui.allow.json 不得登记 brandContrast：模板品牌层始终为空')
  }
  const path = join(root, LOCAL_ALLOW)
  if (!existsSync(path)) return []
  const entries = JSON.parse(readFileSync(path, 'utf8')).brandContrast ?? []
  if (!Array.isArray(entries)) throw new Error(`${LOCAL_ALLOW}：brandContrast 必须是数组`)
  return entries.map((entry) => {
    if (
      typeof entry?.scope !== 'string' ||
      typeof entry.check !== 'string' ||
      typeof entry.reason !== 'string' ||
      !entry.reason.trim()
    ) {
      throw new Error(`${LOCAL_ALLOW}：brandContrast 每条须有 scope、check 与非空 reason`)
    }
    if (entry.floor !== undefined && !(typeof entry.floor === 'number' && entry.floor > 0)) {
      throw new Error(
        `${LOCAL_ALLOW}：brandContrast「${entry.check}」的 floor 必须是正数（登记时的比值）`,
      )
    }
    if (entry.scope === '*' && entry.check.startsWith('无法解析 ')) {
      throw new Error(`${LOCAL_ALLOW}：「${entry.check}」的例外须写具体范围，不能用 *`)
    }
    // scope 统一写仓库相对路径；旧写法 'brand.css' 与 BRAND 同义
    const key = entry.scope === 'brand.css' ? BRAND : entry.scope
    return { ...entry, key, matches: /** @type {{ scope: string, ratio?: number }[]} */ ([]) }
  })
}

/**
 * @typedef {{ scope: string, check: string, message: string, ratio?: number, min?: number }} Failure
 */

/**
 * @param {string} [root]
 * @param {{ uiDir?: string }} [options] uiDir 默认 <root>/packages/ui（测试夹具指向本仓库）
 */
export async function checkBrandContrast(root = ROOT, { uiDir = join(root, 'packages/ui') } = {}) {
  const styles = join(uiDir, 'src/styles')
  const preset = await presetOf(root)
  const globals = readFileSync(join(styles, 'globals.css'), 'utf8')
  const presetCss = readFileSync(join(styles, `presets/${preset}.css`), 'utf8')
  const badgeColors = badgeColorsFromSource(
    readFileSync(join(uiDir, 'src/components/badge.tsx'), 'utf8'),
  )
  const statusTones = statusTonesFromSource(
    readFileSync(join(uiDir, 'src/lib/status-tone.ts'), 'utf8'),
  )
  const brandPath = join(root, BRAND)
  const brand = existsSync(brandPath) ? readFileSync(brandPath, 'utf8') : ''
  const parsed = parseCss(brand, TAILWIND_LAYERS, { path: brandPath, root, file: BRAND })
  const layerOrder = parsed.layers
  const BASE = layerOrder.indexOf('base')

  /** @typedef {{ dark: boolean, site: string | null | undefined, specificity: number, layer: number, order: number, important: boolean, name: string, value: string, file?: string }} Decl */
  /** @type {Decl[]} */
  const decls = []
  /** @param {Record<string, string>} vars @param {Omit<Decl, 'name' | 'value' | 'important' | 'layer'>} where */
  const baseline = (vars, where) => {
    for (const [name, value] of Object.entries(vars)) {
      decls.push({ ...where, layer: BASE, important: false, name, value })
    }
  }
  // globals.css 在文件开头导入预设，基线 :root / .dark 在其后；都在 base 层，按优先级与顺序层叠
  baseline(block(presetCss, `:root[data-preset="${preset}"]`), {
    dark: false,
    site: undefined,
    specificity: 200,
    order: -4,
  })
  baseline(block(presetCss, `:root[data-preset="${preset}"].dark`), {
    dark: true,
    site: undefined,
    specificity: 300,
    order: -3,
  })
  baseline(block(globals, ':root'), { dark: false, site: undefined, specificity: 100, order: -2 })
  baseline(block(globals, '.dark'), { dark: true, site: undefined, specificity: 100, order: -1 })

  /** @type {Failure[]} */
  const failures = []
  const unchecked = new Set()
  /** 不带组合符的局部类、属性选择器（可能挂在 html 上做主题切换）：覆盖了检查用到的变量时给出警告 @type {{ selector: string, names: string[] }[]} */
  const bareLocals = []
  // 同一仓库内的相对导入已顺着读取；外部地址、绝对路径、越出仓库根、读不到的文件与循环导入不会被检查
  for (const problem of parsed.problems) {
    failures.push({
      scope: problem.file,
      check: problem.statement,
      message: `${problem.statement}：${problem.message}；导入文件中的覆盖不会被检查，请把覆盖直接写进 brand.css，或登记例外`,
    })
  }
  for (const rule of parsed.rules) {
    const context = classifyContext(rule.context)
    const shown = rule.context.filter((c) => !/^@(layer|supports)\b/i.test(c))
    // 被导入文件中的规则在报告中带上文件（相对仓库根），例外的 scope 写该文件
    const source = rule.file === BRAND ? '' : `${rule.file}：`
    const names = rule.decls.map((d) => d.name).join('、')
    for (const selector of splitTopLevel(rule.selector, ',').filter(Boolean)) {
      const kind = classifySelector(selector)
      if (
        context.kind !== 'nested' &&
        (kind.kind === 'local' ||
          kind.kind === 'lang' ||
          context.kind === 'local' ||
          context.kind === 'print')
      ) {
        const label = source + [...shown, selector].join(' ')
        unchecked.add(label)
        if (kind.kind === 'local' && kind.bare && context.kind === 'apply') {
          bareLocals.push({ selector: label, names: rule.decls.map((d) => d.name) })
        }
        continue
      }
      const reason =
        context.kind === 'nested'
          ? /** @type {{ reason: string }} */ (context).reason
          : kind.kind === 'unsupported'
            ? kind.reason
            : context.kind === 'apply'
              ? null
              : /** @type {{ reason: string }} */ (context).reason
      if (reason !== null || kind.kind !== 'scope') {
        const where = [...rule.context, selector].join(' ')
        failures.push({
          scope: rule.file,
          check: `无法归入范围 ${where}`,
          message: `无法归入范围 ${where}（覆盖 ${names}）：${reason}；改写为 :root、.dark、:root[data-site="…"] 等支持的写法，或登记例外`,
        })
        continue
      }
      const layer = rule.layer === null ? Number.POSITIVE_INFINITY : layerOrder.indexOf(rule.layer)
      for (const d of rule.decls) {
        decls.push({
          dark: kind.dark,
          site: kind.site,
          specificity: kind.specificity,
          layer,
          order: rule.order,
          important: d.important,
          name: d.name,
          value: d.value,
          file: rule.file,
        })
      }
    }
  }

  // 有具名站点时只按具名站点检查（[data-site] 通用规则并入每个站点）；只有通用规则时作为一个匿名站点
  const brandDecls = decls.filter((d) => d.order >= 0)
  const named = [
    ...new Set(brandDecls.map((d) => d.site).filter((s) => typeof s === 'string')),
  ].sort()
  /** @type {(string | null | undefined)[]} undefined 为全局；null 为匿名站点 */
  const sites = [undefined, ...named]
  if (named.length === 0 && brandDecls.some((d) => d.site === null)) sites.push(null)

  /** 层叠顺序：普通声明按层（未分层最后）、优先级、源码顺序；!important 在其后，层的顺序反转 */
  /** @param {Decl} d */
  const rank = (d) => [
    d.important ? 1 : 0,
    d.important ? -d.layer : d.layer,
    d.specificity,
    d.order,
  ]
  const sorted = [...decls].sort((a, b) => {
    const [x, y] = [rank(a), rank(b)]
    for (let i = 0; i < x.length; i++) {
      const diff = /** @type {number} */ (x[i]) - /** @type {number} */ (y[i])
      if (diff !== 0 && !Number.isNaN(diff)) return diff
    }
    return 0
  })

  const scopes = []
  const used = new Set()
  let total = 0
  for (const site of sites) {
    for (const mode of /** @type {const} */ (['light', 'dark'])) {
      const scope = `${site === undefined ? 'global' : site === null ? 'site' : `site=${site}`} ${mode}`
      /** @type {Record<string, string>} */
      const vars = {}
      /** 取值来自被导入文件的变量 → 文件 @type {Record<string, string>} */
      const origins = {}
      for (const d of sorted) {
        if (d.dark && mode !== 'dark') continue
        if (d.site !== undefined && (site === undefined || (d.site !== null && d.site !== site)))
          continue
        vars[d.name] = d.value
        if (d.file && d.file !== BRAND) origins[d.name] = d.file
        else delete origins[d.name]
      }
      /** @param {string[]} names */
      const from = (...names) => {
        const list = [...new Set(names)]
          .filter((n) => origins[n])
          .map((n) => `${n} 取自 ${origins[n]}`)
        return list.length > 0 ? `（${list.join('，')}）` : ''
      }
      // 记录检查读取过的变量（含 var() 间接引用），用于局部规则的警告
      const tracked = new Proxy(vars, {
        get(target, key) {
          if (typeof key === 'string') used.add(key)
          return target[key]
        },
      })
      const results = checks(tracked, mode, badgeColors, statusTones)
      scopes.push(scope)
      total += results.length
      const unparsed = new Set()
      for (const check of results) {
        if (check.error) {
          const variable = check.error.variable ?? check.fgVar
          if (unparsed.has(variable)) continue
          unparsed.add(variable)
          failures.push({
            scope,
            check: `无法解析 ${variable}`,
            message:
              check.error.value === undefined
                ? `未定义的变量 ${variable}（${check.name}）`
                : `无法解析 ${variable} 的取值「${check.error.value}」${from(variable)}`,
          })
        } else if ((check.ratio ?? 0) < check.min) {
          failures.push({
            scope,
            check: check.name,
            ratio: check.ratio,
            min: check.min,
            message: `${check.name}：${check.fgVar} 对 ${check.bgVar} = ${formatRatio(check.ratio ?? 0)}:1，阈值 ${check.min}:1${from(check.fgVar, check.bgVar)}`,
          })
        }
      }
    }
  }

  const exceptions = readExceptions(root)
  const violations = failures.flatMap((failure) => {
    const matches = exceptions.filter(
      (e) => (e.key === failure.scope || e.key === '*') && e.check === failure.check,
    )
    for (const e of matches) e.matches.push({ scope: failure.scope, ratio: failure.ratio })
    if (matches.length === 0) return [failure]
    // 登记了 floor 的例外：当前比值低于登记时的比值仍然失败
    const below = matches.find(
      (e) => e.floor !== undefined && failure.ratio !== undefined && failure.ratio < e.floor,
    )
    if (below) {
      return [{ ...failure, message: `${failure.message}，低于例外登记的 floor ${below.floor}:1` }]
    }
    return []
  })
  return {
    preset,
    scopes,
    total,
    failures,
    violations,
    allowed: failures.length - violations.length,
    exceptions,
    stale: exceptions.filter((e) => e.matches.length === 0),
    unchecked: [...unchecked],
    imported: parsed.imported,
    warnings: bareLocals
      .map(({ selector, names }) => ({ selector, names: names.filter((n) => used.has(n)) }))
      .filter((w) => w.names.length > 0),
  }
}

/** @param {Awaited<ReturnType<typeof checkBrandContrast>>} result */
export function formatReport(result) {
  const problems = result.violations.length + result.stale.length
  const lines = []
  if (problems > 0) {
    lines.push(`brand.css 对比度检查失败（${problems} 处）：`)
    for (const v of result.violations) lines.push(`  - ${v.scope.padEnd(16)} ${v.message}`)
    for (const e of result.stale) {
      lines.push(`  - ${e.scope.padEnd(16)} ${e.check}：已达标，请删除例外（${LOCAL_ALLOW}）`)
    }
    if (result.violations.length > 0) {
      lines.push(
        `修正：改来源颜色，即 brand.css 中对应的变量（浅色与 .dark 成对）；状态配色不达标时改 packages/ui/src/lib/status-tone.ts 的类名或对应 token`,
        `确实无法修改时才登记例外：${LOCAL_ALLOW} 的 brandContrast（范围 scope、对名 check、原因 reason，选填 floor 为登记时的比值；scope 可写 *）`,
      )
    }
  } else {
    lines.push(
      `brand.css 对比度检查通过：预设 ${result.preset}，${result.scopes.length} 个范围（${result.scopes.join('、')}），共 ${result.total} 组，已登记例外 ${result.exceptions.length} 条（放行 ${result.allowed} 处）`,
    )
  }
  const used = result.exceptions.filter((e) => e.matches.length > 0)
  if (used.length > 0) {
    lines.push('已登记的例外与当前比值：')
    for (const e of used) {
      const current = e.matches
        .map((m) => `${m.scope} ${m.ratio === undefined ? '—' : `${formatRatio(m.ratio)}:1`}`)
        .join('、')
      const floor = e.floor === undefined ? '未登记 floor' : `floor ${e.floor}:1`
      lines.push(`  - ${e.scope.padEnd(16)} ${e.check}：${current}（${floor}）`)
    }
  }
  if (result.imported.length > 0) {
    lines.push(`顺着读取的导入文件：${result.imported.join('、')}`)
  }
  if (result.unchecked.length > 0) {
    lines.push(`未检查的局部或条件规则：${result.unchecked.join('；')}`)
  }
  if (result.warnings.length > 0) {
    lines.push(
      '警告（不影响结果）：以下局部规则覆盖了对比度检查用到的颜色变量，但没有被检查。若它们挂在 html 上做主题切换，',
      '请改写为 :root、.dark、:root[data-site="…"] 等支持的写法；只作用于局部元素时请人工核对对比度：',
    )
    for (const w of result.warnings) lines.push(`  - ${w.selector}（${w.names.join('、')}）`)
  }
  return { ok: problems === 0, text: lines.join('\n') }
}

if (isMain(import.meta.url)) {
  const { ok, text } = formatReport(await checkBrandContrast())
  if (ok) console.log(text)
  else {
    console.error(text)
    process.exitCode = 1
  }
}

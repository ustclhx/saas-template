#!/usr/bin/env node
// 品牌层对比度检查（openspec add-brand-contrast-check）：把 apps/web/src/styles/brand.css 与基线、当前主题预设
// 按浏览器的层叠规则合并后，逐范围（全局与每个站点的浅色、深色）检查与预设测试相同的对比度组合。组合与计算在
// packages/ui/tools/contrast.mjs，预设测试与本检查同源。规则说明见 docs/design-system.md §9.2。
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  badgeColorsFromSource,
  block,
  checks,
  splitTopLevel,
  stripComments,
} from '../packages/ui/tools/contrast.mjs'

const ROOT = resolve(import.meta.dirname, '..')
const BRAND = 'apps/web/src/styles/brand.css'
const LOCAL_ALLOW = 'scripts/check-ui.allow.local.json'
const PRESETS = ['neutral', 'blue', 'violet', 'green']
// 屏幕上总是生效的媒体查询；只在打印时生效的规则列入摘要；其余条件（含 prefers-color-scheme）无法归入范围
const SCREEN_MEDIA = new Set(['', 'all', 'screen', 'only screen', 'not print'])
const PRINT_MEDIA = new Set(['print', 'only print'])
// app.css 先导入 tailwindcss，它按此顺序声明层；基线与预设在 base 层，brand.css 新声明的层排在其后
const TAILWIND_LAYERS = ['theme', 'base', 'components', 'utilities']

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
 * 按大括号遍历 CSS，返回声明了自定义属性的样式规则（含外层 at-rule 与样式规则）与层的声明顺序
 * @param {string} css
 */
export function parseCss(css) {
  const text = stripComments(css)
  /** @type {{ selector: string, decls: ReturnType<typeof customProperties>, context: string[], layer: string | null, order: number }[]} */
  const rules = []
  /** @type {string[]} 层的完整名（a.b）按首次出现排序 */
  const layers = []
  /** @type {{ prelude: string, start: number, layer: string | null }[]} */
  const stack = []
  let start = 0
  let anonymous = 0
  /** @param {string} name */
  const declareLayer = (name) => {
    if (!layers.includes(name)) layers.push(name)
  }
  const currentLayer = () => stack.at(-1)?.layer ?? null
  const inStyleRule = () => stack.length > 0 && !stack.at(-1)?.prelude.startsWith('@')
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch === ';' && !inStyleRule()) {
      // 顶层或 at-rule 块内的语句：只关心 `@layer a, b;` 的层顺序声明
      const statement = text.slice(start, i).trim()
      const names = /^@layer\s+([\s\S]+)$/i.exec(statement)?.[1]
      if (names) {
        for (const name of names.split(',').map((n) => n.trim())) {
          declareLayer(currentLayer() ? `${currentLayer()}.${name}` : name)
        }
      }
      start = i + 1
    } else if (ch === '{') {
      const prelude = (text.slice(start, i).split(';').at(-1) ?? '').replace(/\s+/g, ' ').trim()
      let layer = currentLayer()
      const layerName = /^@layer\b\s*(.*)$/i.exec(prelude)
      if (layerName) {
        const own = layerName[1]?.trim() || `<匿名层 ${++anonymous}>`
        layer = layer ? `${layer}.${own}` : own
        declareLayer(layer)
      }
      stack.push({ prelude, start: i + 1, layer })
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
            context: stack.map((s) => s.prelude),
            layer: open.layer,
            order: rules.length,
          })
        }
      }
      start = i + 1
    }
  }
  return { rules, layers }
}

/**
 * 选择器分类：
 * - scope：可归入检查范围（`:root` / `html`、`.dark`、`[data-site]`、`[data-site="x"]` 的组合）
 * - local：局部作用域（带组合符，或不作用于根元素的类、属性选择器），列入摘要
 * - lang：带 `:lang()` 的语言条件，列入摘要
 * - unsupported：作用于根元素或 body、但带有不认识的条件（如 `[data-theme]`），检查失败
 * @param {string} selector
 */
export function classifySelector(selector) {
  const s = selector.trim()
  if (/:lang\(/i.test(s)) return { kind: 'lang' }
  // 去掉括号与方括号内的内容后再找组合符
  const flat = s.replace(/\[[^\]]*\]/g, '[]').replace(/\([^)]*\)/g, '()')
  if (/[\s>+~]/.test(flat.trim())) return { kind: 'local' }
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
      // 优先级：:root、类与属性计 (0,1,0)，html 计 (0,0,1)
      specificity: lower.reduce((sum, t) => sum + (t === 'html' ? 1 : 100), 0),
    }
  }
  if (roots > 0 || lower.includes('body')) {
    return {
      kind: 'unsupported',
      reason: `根元素上的条件 ${tokens.filter((t) => !known(t.toLowerCase())).join('')} 无法归入范围`,
    }
  }
  return { kind: 'local' }
}

/**
 * 外层 at-rule 与嵌套的分类：apply（屏幕生效）、print（只在打印时生效）、local（@scope）、
 * conditional（其他条件，如 prefers-color-scheme、min-width、@container）、nested（CSS 嵌套）
 * @param {string[]} context
 */
function classifyContext(context) {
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
    return { ...entry, matches: /** @type {{ scope: string, ratio?: number }[]} */ ([]) }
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
  const brandPath = join(root, BRAND)
  const brand = existsSync(brandPath) ? readFileSync(brandPath, 'utf8') : ''
  const parsed = parseCss(brand)
  const layerOrder = [
    ...TAILWIND_LAYERS,
    ...parsed.layers.filter((l) => !TAILWIND_LAYERS.includes(l)),
  ]
  const BASE = layerOrder.indexOf('base')

  /** @typedef {{ dark: boolean, site: string | null | undefined, specificity: number, layer: number, order: number, important: boolean, name: string, value: string }} Decl */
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
  for (const rule of parsed.rules) {
    const context = classifyContext(rule.context)
    const shown = rule.context.filter((c) => !/^@(layer|supports)\b/i.test(c))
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
        unchecked.add([...shown, selector].join(' '))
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
          scope: 'brand.css',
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
  let total = 0
  for (const site of sites) {
    for (const mode of /** @type {const} */ (['light', 'dark'])) {
      const scope = `${site === undefined ? 'global' : site === null ? 'site' : `site=${site}`} ${mode}`
      /** @type {Record<string, string>} */
      const vars = {}
      for (const d of sorted) {
        if (d.dark && mode !== 'dark') continue
        if (d.site !== undefined && (site === undefined || (d.site !== null && d.site !== site)))
          continue
        vars[d.name] = d.value
      }
      const results = checks(vars, mode, badgeColors)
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
                : `无法解析 ${variable} 的取值「${check.error.value}」`,
          })
        } else if ((check.ratio ?? 0) < check.min) {
          failures.push({
            scope,
            check: check.name,
            ratio: check.ratio,
            min: check.min,
            message: `${check.name}：${check.fgVar} 对 ${check.bgVar} = ${formatRatio(check.ratio ?? 0)}:1，阈值 ${check.min}:1`,
          })
        }
      }
    }
  }

  const exceptions = readExceptions(root)
  const violations = failures.flatMap((failure) => {
    const matches = exceptions.filter(
      (e) => (e.scope === failure.scope || e.scope === '*') && e.check === failure.check,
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
        `登记例外：${LOCAL_ALLOW} 的 brandContrast（范围 scope、对名 check、原因 reason，选填 floor 为登记时的比值；scope 可写 *）`,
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
  if (result.unchecked.length > 0) {
    lines.push(`未检查的局部或条件规则：${result.unchecked.join('；')}`)
  }
  return { ok: problems === 0, text: lines.join('\n') }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { ok, text } = formatReport(await checkBrandContrast())
  if (ok) console.log(text)
  else {
    console.error(text)
    process.exitCode = 1
  }
}

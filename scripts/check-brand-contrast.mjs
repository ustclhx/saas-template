#!/usr/bin/env node
// 品牌层对比度检查（openspec add-brand-contrast-check）：把 apps/web/src/styles/brand.css 与基线、当前主题预设
// 合并后，逐范围（全局与每个站点的浅色、深色）检查与预设测试相同的对比度组合。组合与计算在
// packages/ui/tools/contrast.mjs，预设测试与本检查同源。规则说明见 docs/design-system.md §9.2。
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  badgeColorsFromSource,
  block,
  checks,
  declarations,
  stripComments,
} from '../packages/ui/tools/contrast.mjs'

const ROOT = resolve(import.meta.dirname, '..')
const BRAND = 'apps/web/src/styles/brand.css'
const LOCAL_ALLOW = 'scripts/check-ui.allow.local.json'
// 屏幕上生效的媒体查询；其余（含 print）不检查，列入摘要
const SCREEN_MEDIA = new Set(['not print', 'screen', 'all'])

/**
 * 按大括号遍历 CSS，返回每条样式规则的选择器、声明与外层 at-rule
 * @param {string} css
 */
export function styleRules(css) {
  const text = stripComments(css)
  /** @type {{ selector: string, vars: Record<string, string>, atRules: string[] }[]} */
  const rules = []
  /** @type {{ prelude: string, start: number }[]} */
  const stack = []
  let start = 0
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '{') {
      const prelude = (text.slice(start, i).split(';').at(-1) ?? '').replace(/\s+/g, ' ').trim()
      stack.push({ prelude, start: i + 1 })
      start = i + 1
    } else if (text[i] === '}') {
      const open = stack.pop()
      if (open && !open.prelude.startsWith('@')) {
        // 只取本层声明；嵌套规则（CSS nesting）不支持，其内容不计入
        const body = text.slice(open.start, i).replace(/[^{};]*\{[\s\S]*\}/g, '')
        rules.push({
          selector: open.prelude,
          vars: declarations(body),
          atRules: stack.map((s) => s.prelude),
        })
      }
      start = i + 1
    }
  }
  return rules
}

/**
 * 把选择器归一化为范围条件；不支持的写法返回 null
 * @param {string} selector
 * @returns {{ dark: boolean, site: string | null | undefined, specificity: number } | null}
 *   site：undefined 表示不限站点（全局），null 表示所有站点（`[data-site]`），字符串为具名站点
 */
export function scopeOf(selector) {
  const s = selector.replace(/\s+/g, '')
  const tokens = s.match(/:root|\.dark|\[data-site(?:=(?:"[^"]*"|'[^']*'|[\w-]+))?\]/g) ?? []
  if (tokens.join('') !== s || tokens.length === 0) return null
  if (new Set(tokens.map((t) => t.slice(0, 6))).size !== tokens.length) return null
  if (!tokens.includes(':root') && s !== '.dark') return null
  const site = tokens.find((t) => t.startsWith('[data-site'))
  return {
    dark: tokens.includes('.dark'),
    site: site === undefined ? undefined : (/=["']?([^"'\]]+)/.exec(site)?.[1] ?? null),
    specificity: tokens.length,
  }
}

/**
 * 按顶层逗号拆分选择器列表（括号内的逗号不拆，如 `:where(a, button)`）
 * @param {string} selector
 */
export function splitSelectors(selector) {
  const parts = ['']
  let depth = 0
  for (const ch of selector) {
    if (ch === '(') depth++
    else if (ch === ')') depth--
    if (ch === ',' && depth === 0) parts.push('')
    else parts[parts.length - 1] += ch
  }
  return parts.map((s) => s.trim()).filter(Boolean)
}

/** @param {string[]} atRules */
function screenOnly(atRules) {
  return atRules.every((rule) => {
    const media = /^@media\s+(.*)$/i.exec(rule)?.[1]
    return media !== undefined && SCREEN_MEDIA.has(media.trim().toLowerCase())
  })
}

/** 读取 template.config.ts 中的 ui.preset，缺省为 neutral */
export function presetOf(configSource) {
  return (
    /\bui\s*:\s*\{[^}]*?\bpreset\s*:\s*['"]([\w-]+)['"]/.exec(configSource ?? '')?.[1] ?? 'neutral'
  )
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
    return { ...entry, used: 0 }
  })
}

/**
 * @param {string} [root]
 * @param {{ uiDir?: string }} [options] uiDir 默认 <root>/packages/ui（测试夹具指向本仓库）
 */
export function checkBrandContrast(root = ROOT, { uiDir = join(root, 'packages/ui') } = {}) {
  const styles = join(uiDir, 'src/styles')
  const configPath = join(root, 'template.config.ts')
  const preset = presetOf(existsSync(configPath) ? readFileSync(configPath, 'utf8') : '')
  const presetPath = join(styles, `presets/${preset}.css`)
  if (!existsSync(presetPath))
    throw new Error(`template.config.ts 的 ui.preset「${preset}」没有预设样式`)
  const globals = readFileSync(join(styles, 'globals.css'), 'utf8')
  const presetCss = readFileSync(presetPath, 'utf8')
  const badgeColors = badgeColorsFromSource(
    readFileSync(join(uiDir, 'src/components/badge.tsx'), 'utf8'),
  )
  const brandPath = join(root, BRAND)
  const brand = existsSync(brandPath) ? readFileSync(brandPath, 'utf8') : ''

  /** @type {{ dark: boolean, site: string | null | undefined, specificity: number, order: number, vars: Record<string, string> }[]} */
  const rules = []
  const unchecked = new Set()
  let order = 0
  for (const rule of styleRules(brand)) {
    // 摘要只列出覆盖了自定义属性的规则（字体等普通样式与本检查无关）
    const declares = Object.keys(rule.vars).length > 0
    if (!screenOnly(rule.atRules)) {
      if (declares) unchecked.add([...rule.atRules, rule.selector].join(' '))
      continue
    }
    // 选择器列表逐项归入；不支持的项列入摘要
    for (const selector of splitSelectors(rule.selector)) {
      const scope = scopeOf(selector)
      if (scope) rules.push({ ...scope, order: order++, vars: rule.vars })
      else if (declares) unchecked.add(selector)
    }
  }

  const named = [...new Set(rules.map((r) => r.site).filter((s) => typeof s === 'string'))].sort()
  /** @type {(string | null | undefined)[]} undefined 为全局；null 为匿名站点 */
  const sites = [undefined, ...named]
  if (named.length === 0 && rules.some((r) => r.site === null)) sites.push(null)

  const base = { light: block(globals, ':root'), dark: block(globals, '.dark') }
  const presetVars = {
    light: block(presetCss, `:root[data-preset="${preset}"]`),
    dark: block(presetCss, `:root[data-preset="${preset}"].dark`),
  }
  const failures = []
  const scopes = []
  let total = 0
  for (const site of sites) {
    for (const mode of /** @type {const} */ (['light', 'dark'])) {
      const scope = `${site === undefined ? 'global' : site === null ? 'site' : `site=${site}`} ${mode}`
      // 基线与预设都在 @layer base 中，按「基线 → 预设」「浅色 → 深色」合并；
      // brand.css 不分层，按选择器优先级与源码顺序层叠在其上（与浏览器一致）
      const vars = {
        ...base.light,
        ...presetVars.light,
        ...(mode === 'dark' ? { ...base.dark, ...presetVars.dark } : {}),
      }
      const applicable = rules
        .filter(
          (r) =>
            (mode === 'dark' || !r.dark) &&
            (r.site === undefined || (site !== undefined && (r.site === null || r.site === site))),
        )
        .sort((a, b) => a.specificity - b.specificity || a.order - b.order)
      for (const r of applicable) Object.assign(vars, r.vars)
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
            message: `${check.name}：${check.fgVar} 对 ${check.bgVar} = ${(check.ratio ?? 0).toFixed(2)}:1，阈值 ${check.min}:1`,
          })
        }
      }
    }
  }

  const exceptions = readExceptions(root)
  const violations = failures.filter((failure) => {
    const matches = exceptions.filter(
      (e) => (e.scope === failure.scope || e.scope === '*') && e.check === failure.check,
    )
    for (const e of matches) e.used++
    return matches.length === 0
  })
  return {
    preset,
    scopes,
    total,
    failures,
    violations,
    allowed: failures.length - violations.length,
    exceptions: exceptions.length,
    stale: exceptions.filter((e) => e.used === 0),
    unchecked: [...unchecked],
  }
}

/** @param {ReturnType<typeof checkBrandContrast>} result */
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
        `登记例外：${LOCAL_ALLOW} 的 brandContrast（范围 scope、对名 check、原因 reason；scope 可写 *）`,
      )
    }
  } else {
    lines.push(
      `brand.css 对比度检查通过：预设 ${result.preset}，${result.scopes.length} 个范围（${result.scopes.join('、')}），共 ${result.total} 组，已登记例外 ${result.exceptions} 条（放行 ${result.allowed} 处）`,
    )
  }
  if (result.unchecked.length > 0) {
    lines.push(`未检查的局部或非屏幕规则：${result.unchecked.join('；')}`)
  }
  return { ok: problems === 0, text: lines.join('\n') }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { ok, text } = formatReport(checkBrandContrast())
  if (ok) console.log(text)
  else {
    console.error(text)
    process.exitCode = 1
  }
}

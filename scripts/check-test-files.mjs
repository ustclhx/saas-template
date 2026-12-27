#!/usr/bin/env node
// 每个测试文件都要有配置运行它，否则写了等于没写，也没有任何提示。逐个核对仓库里的测试文件：
// - *.test.ts(x)，以及从 vitest 导入的 *.node.ts、*.probe.ts（同后缀的还有 Node 入口源码）：同一个包里某份 vitest 配置的 include 匹配（没写 include 时按 vitest 默认范围）；
// - *.spec.ts、*.selfhost.ts：某一份 Playwright 配置（或其中一个 project）的 testDir 包含它，同时 testMatch 匹配、testIgnore 不排除；
//   或被这样的文件用 import './x.spec.ts' 带入；
// - *.test.mjs：写在 package.json 脚本或 .github/workflows 的 node --test 命令里（node --check 等只检查语法，不算）。
// 只读配置文本，不启动测试工具：vitest 按环境条件加入的 include 算匹配，按条件加入的 exclude 不算排除。
// 命令里读不懂的写法一律不算运行。Playwright 配置里读不懂的写法不猜：可能归它运行的测试单独列为「判断不了」并指出是哪一处，检查同样不通过。
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, matchesGlob, posix } from 'node:path'
import { isMain } from './lib/is-main.mjs'

const VITEST_FILE = /\.test\.tsx?$/
const VITEST_SPECIAL = /\.(?:node|probe)\.ts$/
const PLAYWRIGHT_FILE = /\.(?:spec|selfhost)\.ts$/
const NODE_TEST_FILE = /\.test\.[cm]?js$/
const CONFIG_FILE = /\.config\.ts$/

const stripComments = (text) =>
  text.replace(/^\s*\/\/.*$/gm, '').replace(/^\s*\/\*[\s\S]*?\*\/\s*$/gm, '')

/** 从 open 位置的括号起，返回配对括号之间的文本 */
function balanced(text, open) {
  const pairs = { '[': ']', '(': ')', '{': '}' }
  const stack = []
  let quote = ''
  for (let i = open; i < text.length; i++) {
    const ch = text[i]
    if (quote) {
      if (ch === '\\') i++
      else if (ch === quote) quote = ''
    } else if (ch === "'" || ch === '"' || ch === '`') quote = ch
    else if (pairs[ch]) stack.push(pairs[ch])
    else if (ch === stack.at(-1)) {
      stack.pop()
      if (stack.length === 0) return text.slice(open + 1, i)
    }
  }
  return text.slice(open + 1)
}

const literals = (text) =>
  [...text.matchAll(/'([^'\n]*)'|"([^"\n]*)"|`([^`\n]*)`/g)].map((m) => m[1] ?? m[2] ?? m[3])

/** `...(条件 ? [] : [...])` 整段去掉：按条件加入的 exclude 不算排除 */
function withoutSpreads(text) {
  let rest = text
  for (let at = rest.indexOf('...('); at >= 0; at = rest.indexOf('...('))
    rest = rest.slice(0, at) + rest.slice(at + 4 + balanced(rest, at + 3).length + 1)
  return rest
}

/** 一份 vitest 配置里的每组 include 与它同级的 exclude，相对所在包的目录 */
export function vitestRules(source) {
  const text = stripComments(source)
  const starts = [...text.matchAll(/\binclude:\s*/g)].map((m) => m.index + m[0].length)
  return starts.map((start, index) => {
    const end = starts[index + 1] ?? text.length
    const segment = text.slice(start, end)
    // include: 条件 ? [...] : []
    const open = segment.indexOf('[')
    let include = literals(balanced(segment, open))
    // apps/web 用变量带入各插件的单元测试范围
    if (/\.\.\.pluginUnitTests\b/.test(segment))
      include = [
        ...include,
        ...literals(text).flatMap((value) =>
          value.startsWith('${pluginDir}/')
            ? [value.replace('${pluginDir}', '../../plugins/*')]
            : [],
        ),
      ]
    const exclude = /\bexclude:\s*(?=\[)/.exec(segment)
    return {
      include,
      exclude: exclude
        ? literals(withoutSpreads(balanced(segment, exclude.index + exclude[0].length)))
        : [],
    }
  })
}

/**
 * 与原文等长的文本：注释换成空格，字符串与正则的内容换成 `_`（保留两端定界符），括号、逗号和键名因此可以直接按位置找；
 * tokens 是每个字符串或正则的位置与值。
 */
function maskSource(text) {
  const tokens = []
  let mask = ''
  let i = 0
  while (i < text.length) {
    const rest = text.slice(i)
    const comment = /^(?:\/\/[^\n]*|\/\*[\s\S]*?\*\/)/.exec(rest)?.[0]
    const string = /^(?:'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\[\s\S]|[^`\\])*`)/.exec(
      rest,
    )?.[0]
    const regex =
      !comment && /(?:^|[([{,:=?!&|;])\s*$/.test(mask)
        ? /^\/((?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+)\/([a-z]*)/.exec(rest)
        : null
    const found = comment ?? string ?? regex?.[0]
    if (!found) {
      mask += text[i++]
      continue
    }
    if (comment) mask += ' '.repeat(found.length)
    else {
      const value = regex ? new RegExp(regex[1], regex[2]) : string.slice(1, -1)
      tokens.push({ start: i, end: i + found.length, value })
      mask += found[0] + '_'.repeat(found.length - 2) + found[0]
    }
    i += found.length
  }
  return { text, mask, tokens }
}

/** mask 中从 open 的括号起，配对括号之后的位置 */
function closing(mask, open) {
  let depth = 0
  for (let i = open; i < mask.length; i++) {
    if ('([{'.includes(mask[i])) depth++
    else if (')]}'.includes(mask[i]) && --depth === 0) return i + 1
  }
  return mask.length
}

/**
 * 对象字面量（open 为 `{`）最外层的写法。props 是 `键: 值` 的值范围 [start, end)，简写的值为空；
 * spreads 是展开；odd 是其余写法（计算属性名、带引号的键、方法），可能盖住前面的键，读的人要当作读不懂。
 */
function objectEntries(mask, open) {
  const props = new Map()
  const spreads = []
  const odd = []
  const end = closing(mask, open) - 1
  for (let from = open + 1; from < end; ) {
    const comma = findTop(mask, [from, end], ',')
    const stop = comma < 0 ? end : comma
    const range = trimmed(mask, [from, stop])
    const entry = mask.slice(...range)
    const key = /^(\w+)\s*(?::|$)/.exec(entry)
    if (entry.startsWith('...')) spreads.push([range[0] + 3, range[1]])
    else if (key) props.set(key[1], [range[0] + key[0].length, range[1]])
    else if (entry) odd.push(range)
    from = stop + 1
  }
  return { props, spreads, odd }
}

const PATTERN_KEYS = ['testDir', 'testMatch', 'testIgnore']

/** 去掉两端空白、成对的外层括号与结尾的 `as const` 后的范围 */
function trimmed(mask, [start, end]) {
  for (;;) {
    const text = mask.slice(start, end)
    start += text.length - text.trimStart().length
    end = start + text.trim().replace(/\s+as\s+const$/, '').length
    if (mask[start] !== '(' || closing(mask, start) !== end) return [start, end]
    start++
    end--
  }
}

/** operator 在括号外第一次出现的位置，没有则 -1；`?` 不含 `?.` 与 `??` */
function findTop(mask, [start, end], operator) {
  for (let i = start; i < end; i++) {
    if ('([{'.includes(mask[i])) i = closing(mask, i) - 1
    else if (operator === '?' && /^\?[?.]/.test(mask.slice(i, i + 2))) i++
    else if (mask.startsWith(operator, i)) return i
  }
  return -1
}

/** 三元的两个分支；不是三元时返回 null。条件不读：两边都可能运行 */
function branches(mask, [start, end]) {
  const question = findTop(mask, [start, end], '?')
  if (question < 0) return null
  // 前一个分支里还有三元时，跳过属于它的冒号
  let colon = question
  let nested = question
  do {
    colon = findTop(mask, [colon + 1, end], ':')
    nested = findTop(mask, [nested + 1, colon], '?')
  } while (nested >= 0)
  return [
    [question + 1, colon],
    [colon + 1, end],
  ]
}

/** 名字是哪个文件的默认导入：`import base from '…'` 或 `const { default: base } = await import('…')` */
function defaultImport({ file, source: { mask, tokens } }, name) {
  const found = new RegExp(
    `\\bimport\\s+${name}\\s*(?:,\\s*\\{[^}]*\\}\\s*)?from\\s+(?=['"])|\\bdefault:\\s*${name}\\s*\\}\\s*=\\s*await\\s+import\\(\\s*(?=['"])`,
  ).exec(mask)
  const path = found && tokens.find(({ start }) => start === found.index + found[0].length)?.value
  return typeof path === 'string' ? posix.join(dirname(file), path) : null
}

const snippet = ({ source }, [start, end]) =>
  source.text.slice(start, end).replace(/\s+/g, ' ').slice(0, 80)

/** 整段是一个 `{…}`、`[…]` 或 `(…)` */
const isWhole = (mask, [start, end], open) => mask[start] === open && closing(mask, start) === end

/** 整个展开就是 `条件 && { trace: 'off' }`（没有三元和 `||`），对象里都是普通的键，且没有收集范围，展开它不影响结论 */
function harmless({ mask }, range) {
  const whole = trimmed(mask, range)
  const and = findTop(mask, whole, '&&')
  if (and < 0 || ['?', '||'].some((operator) => findTop(mask, whole, operator) >= 0)) return false
  const value = trimmed(mask, [and + 2, whole[1]])
  if (!isWhole(mask, value, '{')) return false
  const { props, spreads, odd } = objectEntries(mask, value[0])
  return (
    spreads.length + odd.length === 0 &&
    ![...PATTERN_KEYS, 'projects'].some((key) => props.has(key))
  )
}

/**
 * projects 列表里的各项，只认能直接读出的写法：数组、本文件的数组常量、另一份配置的 `base.projects`、
 * `列表.map((p) => ({ ...p, 键: 值 }))`，以及在它们之间选择的三元。其余一律把原文记进 unread，不推测。
 * 每一项是 `{ range }`（一段表达式）或 `{ options }`（已经读出的 project）。
 */
function readList(ctx, range, unread) {
  const { mask } = ctx.source
  const [start, whole] = trimmed(mask, range)
  const text = mask.slice(start, whole).replace(/\s*\?\?\s*\[\s*\]$/, '')
  const end = start + text.length
  const both = branches(mask, [start, end])
  if (both) return both.flatMap((branch) => readList(ctx, branch, unread))

  if (isWhole(mask, [start, end], '[')) {
    const items = []
    for (let from = start + 1; from < end - 1; ) {
      const comma = findTop(mask, [from, end - 1], ',')
      const stop = comma < 0 ? end - 1 : comma
      const item = trimmed(mask, [from, stop])
      const spread = [item[0] + 3, item[1]]
      if (!mask.startsWith('...', item[0])) {
        if (item[0] < item[1]) items.push({ range: item })
      }
      // 按条件加入的 project 不一定存在；在 projects 外层写三元的，两边都明确写了出来
      else if (branches(mask, trimmed(mask, spread))) unread.push(snippet(ctx, item))
      else items.push(...readList(ctx, spread, unread))
      from = stop + 1
    }
    return items
  }

  if (/^\w+$/.test(text)) {
    const constant = new RegExp(`\\bconst\\s+${text}\\b[^=]*=\\s*(?=\\[)`).exec(mask)
    const open = constant && constant.index + constant[0].length
    // 数组后面还接着调用、取值或运算的，以及之后又被改动的，都不是眼前这个数组
    if (
      constant &&
      /^(?:\s+as\s+const)?[ \t]*(?:;|$|\n\s*(?![\s.([?|&+`]))/.test(
        mask.slice(closing(mask, open)),
      ) &&
      !new RegExp(`\\b${text}\\s*(?:\\[|\\??\\.(?!map\\b))`).test(mask.slice(open))
    )
      return readList(ctx, [open, closing(mask, open)], unread)
  }

  const base = /^(\w+)\??\.projects!?$/.exec(text)?.[1]
  const path = base && defaultImport(ctx, base)
  if (path) {
    const config = playwrightConfig(path, ctx.read, ctx.exists, ctx.seen)
    if (!config.broken && config.projects && config.unread.length === 0)
      return config.projects.map((options) => ({ options }))
  }

  const items = readMap(ctx, [start, end])
  if (items) return items
  unread.push(snippet(ctx, [start, whole]))
  return []
}

/** `列表.map((p) => ({ ...p, 键: 值 }))`：列表读得懂、回调只写一个对象字面量时返回各项，否则返回 null */
function readMap(ctx, [start, end]) {
  const { mask } = ctx.source
  const map = findTop(mask, [start, end], '.map')
  if (map < 0 || !isWhole(mask, [map + 4, end], '(')) return null
  const call = trimmed(mask, [map + 4, end])
  const head = /^(?:(\w+)|\(\s*(\w+)\s*\))\s*=>\s*(?=\()/.exec(mask.slice(...call))
  if (!head) return null
  const body = trimmed(mask, [call[0] + head[0].length, call[1]])
  if (!isWhole(mask, body, '{')) return null
  const entries = objectEntries(mask, body[0])
  const isItem = (range) => mask.slice(...range) === (head[1] ?? head[2])
  const own = ownOptions(ctx, { ...entries, spreads: entries.spreads.filter((s) => !isItem(s)) })
  const inherits = entries.spreads.find(isItem)
  // 写在 ...p 前面的键会被 p 里的同名键盖掉
  if (!own || (inherits && firstPattern(entries) < inherits[0])) return null

  const failed = []
  const list = readList(ctx, [start, mask[map - 1] === '?' ? map - 1 : map], failed)
  if (failed.length > 0) return null
  const options = list.map((item) => {
    const from = inherits ? projectOptions(ctx, item) : {}
    return from && { ...from, ...own }
  })
  return options.every(Boolean) ? options.map((value) => ({ options: value })) : null
}

/** 第一个收集范围的键写在哪里；没有写就是 Infinity */
const firstPattern = ({ props }) =>
  Math.min(...[...PATTERN_KEYS, 'projects'].map((key) => props.get(key)?.[0] ?? Infinity))

/** 列表里的一个 project；不是对象字面量，或带着读不懂的键与展开时返回 null */
function projectOptions(ctx, { range, options }) {
  if (options) return options
  const { mask } = ctx.source
  return isWhole(mask, range, '{') ? ownOptions(ctx, objectEntries(mask, range[0])) : null
}

/** 对象里写明的 testDir / testMatch / testIgnore，值读不懂的记 null；对象本身读不懂时返回 null */
function ownOptions(ctx, { props, spreads, odd }) {
  if (odd.length > 0 || !spreads.every((range) => harmless(ctx.source, range))) return null
  const options = {}
  for (const key of PATTERN_KEYS)
    if (props.has(key)) options[key] = readPatterns(ctx.source, props.get(key))
  if (options.testDir)
    options.testDir = typeof options.testDir === 'string' ? options.testDir : null
  return options
}

/** 直接写出的字符串、正则或由它们组成的数组；变量、展开、拼接、带转义的字符串等一律返回 null */
function readPatterns({ mask, tokens }, range) {
  const [start, end] = trimmed(mask, range)
  const literal = ([from, to]) => {
    const token = tokens.find((item) => item.start === from && item.end === to)
    return typeof token?.value === 'string' && /\\|\$\{/.test(token.value) ? null : token?.value
  }
  if (!isWhole(mask, [start, end], '[')) return literal([start, end]) ?? null
  const values = []
  for (let from = start + 1; from < end - 1; ) {
    const comma = findTop(mask, [from, end - 1], ',')
    const stop = comma < 0 ? end - 1 : comma
    const item = trimmed(mask, [from, stop])
    if (item[0] < item[1]) values.push(literal(item))
    from = stop + 1
  }
  return values.every(Boolean) ? values : null
}

const PLAYWRIGHT_DEFAULT_MATCH = '**/*.@(spec|test).?(c|m)[jt]s?(x)'

/**
 * 一份 Playwright 配置实际收集的范围，每个 project 一项：目录、匹配、排除成对，不跨配置汇总。
 * `...base` 沿用另一份配置；目录保留原文，由最终那份配置按自己的位置解析（与 Playwright 相同）。
 * broken 是整份读不懂的原因，unread 是 projects 里读不懂的写法。
 */
function playwrightConfig(file, read, exists, seen = []) {
  const broken = (reason) => ({ options: {}, projects: null, unread: [], broken: reason })
  if (seen.includes(file) || !exists(file)) return broken(`沿用的 ${file}`)
  const ctx = { file, source: maskSource(read(file)), read, exists, seen: [...seen, file] }
  const { mask } = ctx.source
  const start = /\bexport\s+default\s+(defineConfig\s*\(\s*)?(?=\{)/.exec(mask)
  const open = start && start.index + start[0].length
  // defineConfig 可以传多个对象，后面的盖过前面的
  if (!start || (start[1] && !/^\s*,?\s*\)/.test(mask.slice(closing(mask, open)))))
    return broken('export default')
  const entries = objectEntries(mask, open)

  let inherited = { options: { testDir: '.' }, projects: null, unread: [] }
  const shared = entries.spreads.filter((range) => !harmless(ctx.source, range))
  for (const range of shared) {
    const text = mask.slice(...range)
    const from = /^\w+$/.test(text) && defaultImport(ctx, text)
    // 沿用的配置要写在最前面：写在后面会盖掉前面的键
    if (!from || shared.length > 1 || firstPattern(entries) < range[0])
      return broken(`展开 ...${snippet(ctx, range)}`)
    inherited = playwrightConfig(from, read, exists, ctx.seen)
    if (inherited.broken) return inherited
  }
  if (entries.odd.length > 0) return broken(snippet(ctx, entries.odd[0]))
  const options = { ...inherited.options, ...ownOptions(ctx, { ...entries, spreads: [] }) }
  const range = entries.props.get('projects')
  if (!range) return { ...inherited, options }

  const unread = []
  const projects = []
  // 简写 `projects,` 没有值，名字就是变量
  const written = range[0] < range[1] ? range : [range[0] - 'projects'.length, range[0]]
  for (const item of readList(ctx, written, unread)) {
    const project = projectOptions(ctx, item)
    if (project) projects.push(project)
    else unread.push(snippet(ctx, item.range))
  }
  return { options, projects, unread }
}

/**
 * runs：确定会收集的范围。unclear：读不懂、因而可能收集更多的范围，`what` 指出是配置里的哪一处。
 * @param {string} root 配置所在的包；目录读不懂时，包里的测试都可能归它
 */
function playwrightRuns(file, root, read, exists) {
  const config = playwrightConfig(file, read, exists)
  const maybe = (what, scope) => ({ config: file, what, dir: root || '.', ignore: [], ...scope })
  if (config.broken) return { runs: [], unclear: [maybe(config.broken)] }
  const runs = []
  const unclear = config.unread.map((text) => maybe(`projects 里的 ${text}`))
  for (const project of config.projects ?? [{}]) {
    const {
      testDir,
      testMatch = PLAYWRIGHT_DEFAULT_MATCH,
      testIgnore = [],
    } = {
      ...config.options,
      ...project,
    }
    // 读得懂的几项仍用来排除明显不归它的测试
    const known = {
      ...(testDir !== null && { dir: posix.normalize(posix.join(dirname(file), testDir)) }),
      ...(testMatch !== null && { match: [testMatch].flat() }),
      ignore: [testIgnore ?? []].flat(),
    }
    const unknown = Object.entries({ testDir, testMatch, testIgnore }).filter(([, v]) => v === null)
    if (unknown.length === 0) runs.push(known)
    else unclear.push(maybe(unknown.map(([key]) => key).join('、'), known))
  }
  return { runs, unclear }
}

/** 与 Playwright 相同：通配写法对绝对路径匹配，没有以 **\/ 开头的自动补上 */
const matchesAny = (path, patterns) =>
  patterns.some((pattern) =>
    typeof pattern === 'string'
      ? matchesGlob(path, pattern.startsWith('**/') ? pattern : `**/${pattern}`)
      : new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, '')).test(`/${path}`),
  )

/** 命令文本里由 node --test 运行的文件参数；`cd` 之后目录不明，不再计入 */
export function nodeTestFiles(command) {
  const files = []
  for (const part of command.split(/&&|\|\||[;|\n]/)) {
    const words = [...part.matchAll(/'([^']*)'|"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3])
    while (/^[A-Za-z_]\w*=/.test(words[0] ?? '')) words.shift()
    if (words[0] === 'cd') break
    if (words[0] !== 'node') continue
    // --test 要在第一个文件之前，否则是传给那个脚本的参数
    const flags = words.slice(1, 1 + words.slice(1).findIndex((word) => NODE_TEST_FILE.test(word)))
    if (!flags.includes('--test') || flags.some((word) => /^(?:--check|-c)$/.test(word))) continue
    if (flags.some((word) => !word.startsWith('-'))) continue
    files.push(...words.slice(1 + flags.length).filter((word) => NODE_TEST_FILE.test(word)))
  }
  return files
}

/** package.json 的各条脚本；工作流里的各行命令（去掉注释、`run:` 前缀，接上反斜杠续行） */
function commandsIn(file, text) {
  if (file.endsWith('package.json')) return Object.values(JSON.parse(text).scripts ?? {})
  return text
    .replace(/\\\n\s*/g, ' ')
    .split('\n')
    .map((line) => line.replace(/(?:^|\s)#.*$/, '').replace(/^\s*(?:-\s+)?(?:run:\s*)?/, ''))
}

/**
 * @param {readonly string[]} files 仓库里的全部文件
 * @param {(path: string) => string} read
 * @returns {{ missing: string[], unclear: { file: string, config: string, what: string }[] }}
 *   missing：没有配置运行的测试文件；unclear：可能由某份配置运行，但那份配置的 what 这一处读不懂
 */
export function checkTestFiles(files, read) {
  const packages = files
    .filter((file) => file.endsWith('/package.json'))
    .map((file) => dirname(file))
    .sort((a, b) => b.length - a.length)
  const packageOf = (file) => packages.find((dir) => file.startsWith(`${dir}/`)) ?? ''

  const vitest = files.filter(
    (file) => CONFIG_FILE.test(file) && read(file).includes("from 'vitest/config'"),
  )
  const isVitestFile = (file) =>
    VITEST_FILE.test(file) || (VITEST_SPECIAL.test(file) && read(file).includes("from 'vitest'"))
  const rules = vitest.flatMap((file) =>
    vitestRules(read(file)).map((rule) => ({ dir: packageOf(file), ...rule })),
  )
  // 包里没有写 include 的配置，也算运行 vitest 默认范围
  for (const dir of packages) {
    const configs = vitest.filter((file) => packageOf(file) === dir)
    if (
      /"test":\s*"[^"]*vitest run/.test(read(`${dir}/package.json`)) &&
      !configs.some((file) => /\binclude:/.test(read(file)))
    )
      rules.push({ dir, include: ['**/*.test.{ts,tsx}'], exclude: [] })
  }
  const resolve = (dir, glob) => posix.normalize(posix.join(dir, glob))
  const byVitest = (file) =>
    rules.some(
      ({ dir, include, exclude }) =>
        include.some((glob) => matchesGlob(file, resolve(dir, glob))) &&
        !exclude.some((glob) => matchesGlob(file, resolve(dir, glob))),
    )

  const known = new Set(files)
  const playwright = files
    .filter((file) => CONFIG_FILE.test(file) && read(file).includes("from '@playwright/test'"))
    .map((file) => playwrightRuns(file, packageOf(file), read, (path) => known.has(path)))
  const covers = (file, { dir, match, ignore }) =>
    (dir === '.' || file.startsWith(`${dir}/`)) &&
    (!match || matchesAny(file, match)) &&
    !matchesAny(file, ignore)
  const runs = playwright.flatMap((config) => config.runs)
  const browserTests = files.filter((file) => PLAYWRIGHT_FILE.test(file))
  const collected = new Set(browserTests.filter((file) => runs.some((run) => covers(file, run))))
  // Set 迭代时会接着走到新加入的文件，所以逐层带入的也算
  for (const file of collected) {
    const { mask, tokens } = maskSource(read(file))
    for (const { start, value } of tokens) {
      if (!/(?:^|\n)\s*import\s*$/.test(mask.slice(0, start)) || typeof value !== 'string') continue
      const target = posix.join(dirname(file), value)
      if (value.startsWith('.') && PLAYWRIGHT_FILE.test(target) && known.has(target))
        collected.add(target)
    }
  }

  const commands = files
    .filter((file) => /(?:^|\/)package\.json$|^\.github\/workflows\/.+\.ya?ml$/.test(file))
    .flatMap((file) =>
      commandsIn(file, read(file))
        .flatMap(nodeTestFiles)
        .map((glob) => ({ dir: file.startsWith('.github/') ? '' : dirname(file), glob })),
    )
  const byNode = (file) => commands.some(({ dir, glob }) => matchesGlob(file, resolve(dir, glob)))

  const missing = []
  const unclear = []
  for (const file of files) {
    if (PLAYWRIGHT_FILE.test(file) && !collected.has(file)) {
      const maybe = playwright.flatMap((config) => config.unclear).find((run) => covers(file, run))
      if (maybe) unclear.push({ file, config: maybe.config, what: maybe.what })
      else missing.push(file)
    } else if (
      (isVitestFile(file) && !byVitest(file)) ||
      (NODE_TEST_FILE.test(file) && !byNode(file))
    )
      missing.push(file)
  }
  return { missing, unclear }
}

if (isMain(import.meta.url)) {
  const root = join(import.meta.dirname, '..')
  const files = execFileSync('git', ['ls-files', '-co', '--exclude-standard'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
    .split('\n')
    .filter((file) => file && existsSync(join(root, file)))
  const { missing, unclear } = checkTestFiles(files, (path) =>
    readFileSync(join(root, path), 'utf8'),
  )
  if (missing.length > 0) {
    console.error('以下测试文件没有任何配置会运行：')
    for (const file of missing) console.error(`  ${file}`)
    console.error(
      [
        '改法（确实不要的测试就删掉）：',
        '- *.test.ts(x)、*.node.ts、*.probe.ts：移到所在包 vitest 配置 include 覆盖的目录，或在 include 里加上它。',
        '- *.spec.ts、*.selfhost.ts：移到某份 Playwright 配置的 testDir 里，并让同一份配置的 testMatch 匹配、testIgnore 不排除。',
        '- *.test.mjs：写进 package.json 脚本或工作流的 `node --test <文件>`，--test 写在文件前面，一条命令写在一行里，前面不要 cd。',
      ].join('\n'),
    )
  }
  if (unclear.length > 0) {
    console.error(
      '以下测试文件判断不了有没有运行：可能归它运行的 Playwright 配置里有读不懂的写法。',
    )
    for (const { file, config, what } of unclear) console.error(`  ${file} ← ${config} 的 ${what}`)
    console.error(
      [
        '改法：把上面指出的那一处换成能直接读出的写法，不必移动测试：',
        '- testDir、testMatch、testIgnore 直接写字符串、正则或由它们组成的数组，不写变量、展开和条件；某个 project 要排除别的范围，就在它自己那里写 testIgnore。',
        '- 沿用别的配置写 `...base`，放在最前面；只要它的 projects 写 `base.projects`。',
        '- projects 写数组、数组常量，或 `列表.map((p) => ({ ...p, 键: 值 }))`；要按环境区分，就在整个 projects 外层写 `条件 ? [...] : [...]`。',
      ].join('\n'),
    )
  }
  if (missing.length + unclear.length > 0) process.exit(1)
  console.log('测试文件归属检查通过')
}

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

/** 对象字面量（open 为 `{`）最外层的键与展开，值以 [start, end) 表示 */
function objectEntries(mask, open) {
  const props = new Map()
  const spreads = []
  const end = closing(mask, open) - 1
  let start = open + 1
  for (let i = start; i <= end; i++) {
    if (i < end && '([{'.includes(mask[i])) {
      i = closing(mask, i) - 1
      continue
    }
    if (i < end && mask[i] !== ',') continue
    const entry = mask.slice(start, i)
    const key = /^\s*(\w+)\s*(:?)/.exec(entry)
    if (/^\s*\.\.\./.test(entry))
      spreads.push({ text: entry.trim().slice(3).trim(), at: start, end: i })
    // 简写 `testDir,` 与方法写法没有可读的值
    else if (key) {
      const stop = start + key[0].trimEnd().length
      props.set(key[1], key[2] ? [stop, i] : [stop, stop])
    }
    start = i + 1
  }
  return { props, spreads }
}

const hasVariable = ({ value }) => typeof value === 'string' && value.includes('${')

const PATTERN_KEYS = ['testDir', 'testMatch', 'testIgnore']
const PATTERN_TEXT = new RegExp(`\\b(?:${PATTERN_KEYS.join('|')})\\b`)

/**
 * testMatch / testIgnore 的值。conditional 是 `...(条件 ? [...] : [])` 里的模式；
 * unknown 表示除字符串、正则、数组与这种展开外还有别的写法（变量、函数调用等）。
 */
function readPatterns({ mask, tokens }, [start, end]) {
  let rest = mask.slice(start, end)
  const spreads = []
  for (let at = rest.indexOf('...('); at >= 0; at = rest.indexOf('...(')) {
    const stop = closing(rest, at + 3)
    spreads.push([start + at, start + stop])
    rest = rest.slice(0, at) + ' '.repeat(stop - at) + rest.slice(stop)
  }
  const always = []
  const conditional = []
  for (const token of tokens) {
    if (token.start < start || token.end > end) continue
    // 模板字符串里的变量读不出值，留在 rest 里算读不懂
    if (hasVariable(token)) continue
    const inSpread = spreads.some(([from, to]) => token.start >= from && token.end <= to)
    ;(inSpread ? conditional : always).push(token.value)
    if (!inSpread)
      rest =
        rest.slice(0, token.start - start) +
        ' '.repeat(token.end - token.start) +
        rest.slice(token.end - start)
  }
  return {
    always,
    conditional,
    unknown:
      tokens.some((token) => token.start >= start && token.end <= end && hasVariable(token)) ||
      (!rest.trim() ? always.length === 0 : /[^\s,[\]]/.test(rest)),
  }
}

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

/** 名字从哪个文件导入、原名是什么；默认导入的原名是 default */
function importOf({ file, source: { mask, tokens } }, name) {
  const at = (match) => {
    const path = tokens.find((token) => token.start === match.index + match[0].length)?.value
    return typeof path === 'string' ? posix.join(dirname(file), path) : ''
  }
  // import base from '…'，或 const { default: base } = await import('…')
  const whole = new RegExp(
    `\\bimport\\s+${name}\\s*(?:,\\s*\\{[^}]*\\}\\s*)?from\\s+(?=['"])|\\bdefault:\\s*${name}\\s*\\}\\s*=\\s*await\\s+import\\(\\s*(?=['"])`,
  ).exec(mask)
  if (whole) return { path: at(whole), exported: 'default' }
  for (const match of mask.matchAll(/\bimport\s+(?:\w+\s*,\s*)?\{([^}]*)\}\s*from\s+(?=['"])/g))
    for (const item of match[1].split(',')) {
      const [, exported, local = exported] = /^\s*(\w+)(?:\s+as\s+(\w+))?\s*$/.exec(item) ?? []
      if (local === name) return { path: at(match), exported }
    }
  return null
}

const snippet = ({ source }, [start, end]) =>
  source.text.slice(start, end).replace(/\s+/g, ' ').slice(0, 80)

/**
 * 数组表达式的元素：数组字面量、数组常量（本文件或具名导入）、另一份配置的 `base.projects`、`.map(…)`、
 * 三元、`??`、`&&` 与展开。读不懂的写法把原文记进 unread。
 * 元素是 `{ ctx, range }`（一段表达式）或 `{ options }`（已经读出的 project）。
 */
function readList(ctx, range, unread) {
  const { mask } = ctx.source
  const [start, end] = trimmed(mask, range)
  const text = mask.slice(start, end)
  const both = branches(mask, [start, end])
  if (both) return both.flatMap((branch) => readList(ctx, branch, unread))
  const nullish = findTop(mask, [start, end], '??')
  if (nullish >= 0)
    return [
      ...readList(ctx, [start, nullish], unread),
      ...readList(ctx, [nullish + 2, end], unread),
    ]
  const and = findTop(mask, [start, end], '&&')
  if (and >= 0) return readList(ctx, [and + 2, end], unread)

  if (mask[start] === '[' && closing(mask, start) === end) {
    const items = []
    for (let from = start + 1; from < end - 1; ) {
      const comma = findTop(mask, [from, end - 1], ',')
      const stop = comma < 0 ? end - 1 : comma
      const item = trimmed(mask, [from, stop])
      if (mask.startsWith('...', item[0]))
        items.push(...readList(ctx, [item[0] + 3, item[1]], unread))
      else if (item[0] < item[1]) items.push({ ctx, range: item })
      from = stop + 1
    }
    return items
  }

  if (/^\w+$/.test(text) && !ctx.names?.includes(text)) {
    const constant = new RegExp(`\\bconst\\s+${text}\\b[^=]*=\\s*(?=\\[)`).exec(mask)
    const next = { ...ctx, names: [...(ctx.names ?? []), text] }
    if (constant) {
      const from = constant.index + constant[0].length
      return readList(next, [from, closing(mask, from)], unread)
    }
    const from = importOf(ctx, text)
    if (from && from.exported !== 'default' && ctx.exists(from.path)) {
      const source = maskSource(ctx.read(from.path))
      const there = new RegExp(`\\bexport\\s+const\\s+${from.exported}\\b[^=]*=\\s*(?=\\[)`).exec(
        source.mask,
      )
      if (there) {
        const open = there.index + there[0].length
        const other = { ...next, file: from.path, source }
        return readList(other, [open, closing(source.mask, open)], unread)
      }
    }
  }

  const base = /^(\w+)\??\.projects!?$/.exec(text)?.[1]
  const from = base && importOf(ctx, base)
  if (from?.exported === 'default') {
    const config = playwrightConfig(from.path, ctx.read, ctx.exists, ctx.seen)
    if (!config.broken && config.unread.length === 0)
      return (config.projects ?? [{}]).map((options) => ({ options }))
  }

  const map = findTop(mask, [start, end], '.map')
  const list = mask[map - 1] === '?' ? map - 1 : map
  const items = map < 0 ? null : readMap(ctx, [start, list], [map + 4, end])
  if (items) return items
  unread.push(snippet(ctx, [start, end]))
  return []
}

/** `列表.map((p) => ({ …p, 键: 值 }))`：回调只写一个对象字面量时读得懂，否则返回 null */
function readMap(ctx, list, call) {
  const { mask } = ctx.source
  const [from, to] = trimmed(mask, call)
  const head = /^(?:\(\s*)?(\w+|\{[^{}]*\})\s*(?:,\s*\w+\s*)?\)?\s*=>\s*(?=\()/.exec(
    mask.slice(from, to),
  )
  if (!head) return null
  const body = trimmed(mask, [from + head[0].length, to])
  if (mask[body[0]] !== '{' || closing(mask, body[0]) !== body[1]) return null
  const entries = objectEntries(mask, body[0])
  const whole = entries.spreads.filter(({ text }) => text === head[1])
  if (entries.spreads.some((spread) => !whole.includes(spread) && !harmless(spread))) return null
  // 写在 ...p 前面的键会被 p 里的同名键盖掉
  if (whole.some(({ at }) => PATTERN_KEYS.some((key) => entries.props.get(key)?.[0] < at)))
    return null

  // 回调的参数（或解构出的名字）在某个元素里对应的表达式
  const valueIn = (item) => (expression) => {
    if (!item.range) return null
    const { source } = item.ctx
    if (expression === head[1]) return item
    const key = head[1].startsWith('{')
      ? (new RegExp(`[{,]\\s*(\\w+)\\s*:\\s*${expression}\\s*[,}]`).exec(head[1])?.[1] ??
        (new RegExp(`[{,]\\s*${expression}\\s*[,}]`).test(head[1]) ? expression : null))
      : new RegExp(`^${head[1]}\\.(\\w+)$`).exec(expression)?.[1]
    const range =
      key && source.mask[item.range[0]] === '{'
        ? objectEntries(source.mask, item.range[0]).props.get(key)
        : null
    return range && range[0] < range[1] ? { ctx: item.ctx, range } : null
  }

  // 没有用到元素里的 testDir / testMatch / testIgnore 时，不必读懂列表
  const same = ownOptions(ctx, entries.props)
  if (whole.length === 0 && readable(same)) return [{ options: same }]
  const failed = []
  const items = readList(ctx, list, failed)
  if (failed.length > 0) return null
  const options = items.map((item) => {
    const inherited = whole.length > 0 ? projectOptions(item) : {}
    return inherited && { ...inherited, ...ownOptions(ctx, entries.props, valueIn(item)) }
  })
  return options.every(Boolean) ? options.map((value) => ({ options: value })) : null
}

const readable = (options) =>
  options.dir !== null && !options.testMatch?.unknown && !options.testIgnore?.unknown

/** `...(条件 && { trace: 'off' })` 这类不含收集范围的展开不影响结论 */
const harmless = ({ text }) => text.startsWith('(') && !PATTERN_TEXT.test(text)

/** 列表里的一个 project；不是对象字面量或带着读不懂的展开时返回 null */
function projectOptions({ ctx, range, options }) {
  if (options) return options
  const { mask } = ctx.source
  if (mask[range[0]] !== '{' || closing(mask, range[0]) !== range[1]) return null
  const { props, spreads } = objectEntries(mask, range[0])
  return spreads.every(harmless) ? ownOptions(ctx, props) : null
}

/** 对象里写明的 testDir / testMatch / testIgnore；lookup 把 `.map` 回调里的参数换成元素里的值 */
function ownOptions(ctx, props, lookup) {
  const options = {}
  for (const key of PATTERN_KEYS) {
    const written = props.get(key)
    if (!written) continue
    let value = { ctx, range: trimmed(ctx.source.mask, written) }
    // 简写 `testMatch,` 没有值，名字就是变量
    const expression = ctx.source.mask.slice(...value.range) || key
    if (/^\w+(?:\.\w+)?$/.test(expression)) value = lookup?.(expression) ?? value
    let { source } = value.ctx
    if (lookup)
      source = {
        ...source,
        tokens: source.tokens.map((token) =>
          hasVariable(token) ? { ...token, value: filled(token.value, lookup) } : token,
        ),
      }
    if (key !== 'testDir') options[key] = readPatterns(source, value.range)
    else {
      const [start, end] = trimmed(source.mask, value.range)
      const token = source.tokens.find((item) => item.start === start && item.end === end)
      options.dir = token && !hasVariable(token) ? token.value : null
    }
  }
  return options
}

/** 模板字符串里的 `${p}`、`${p.key}` 换成元素里的字符串，换不了的原样留下 */
const filled = (template, lookup) =>
  template.replace(/\$\{\s*(\w+(?:\.\w+)?)\s*\}/g, (text, expression) => {
    const found = lookup(expression)
    const range = found && trimmed(found.ctx.source.mask, found.range)
    const token =
      range &&
      found.ctx.source.tokens.find(({ start, end }) => start === range[0] && end === range[1])
    return typeof token?.value === 'string' ? token.value : text
  })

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
  const start = /\bexport\s+default\s+(?:defineConfig\s*\(\s*)?(?=\{)/.exec(mask)
  if (!start) return broken('export default')
  const { props, spreads } = objectEntries(mask, start.index + start[0].length)

  let inherited = { options: { dir: '.' }, projects: null, unread: [] }
  for (const spread of spreads) {
    const from = /^\w+$/.test(spread.text) ? importOf(ctx, spread.text) : null
    if (from?.exported === 'default') {
      inherited = playwrightConfig(from.path, read, exists, ctx.seen)
      if (inherited.broken) return inherited
    } else if (!harmless(spread) || /\bprojects\b/.test(spread.text))
      return broken(`展开 ${snippet(ctx, trimmed(mask, [spread.at, spread.end]))}`)
  }
  const options = { ...inherited.options, ...ownOptions(ctx, props) }
  const range = props.get('projects')
  if (!range) return { ...inherited, options }

  const unread = []
  const projects = []
  // 简写 `projects,` 没有值，名字就是变量
  const written = range[0] < range[1] ? range : [range[0] - 'projects'.length, range[0]]
  for (const item of readList(ctx, written, unread)) {
    const project = projectOptions(item)
    if (project) projects.push(project)
    else unread.push(snippet(item.ctx, item.range))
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
    const run = { ...config.options, ...project }
    const match = run.testMatch
      ? [...run.testMatch.always, ...run.testMatch.conditional]
      : [PLAYWRIGHT_DEFAULT_MATCH]
    // 按环境排除的目录由自己写了 testDir 的 project 收集；沿用总目录的 project 按已排除算
    const ignore = run.testIgnore
      ? [...run.testIgnore.always, ...(project.dir ? [] : run.testIgnore.conditional)]
      : []
    const dir = run.dir === null ? null : posix.normalize(posix.join(dirname(file), run.dir))
    const known = { ...(dir && { dir }), ...(!run.testMatch?.unknown && { match }), ignore }
    if (dir === null) unclear.push(maybe('testDir', known))
    if (run.testMatch?.unknown) unclear.push(maybe('testMatch', known))
    if (run.testIgnore?.unknown) unclear.push(maybe('testIgnore', known))
    if (dir !== null && !run.testIgnore?.unknown) runs.push({ dir, match, ignore })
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
        '- testDir、testMatch、testIgnore 直接写字符串、正则或数组。',
        '- 沿用别的配置写 `...base`，只要它的 projects 写 `base.projects`。',
        '- projects 写数组、数组常量，或 `列表.map((p) => ({ ...p, 键: 值 }))`；函数生成的列表读不懂。',
      ].join('\n'),
    )
  }
  if (missing.length + unclear.length > 0) process.exit(1)
  console.log('测试文件归属检查通过')
}

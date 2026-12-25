#!/usr/bin/env node
// 每个测试文件都要有配置运行它，否则写了等于没写，也没有任何提示。逐个核对仓库里的测试文件：
// - *.test.ts(x)，以及从 vitest 导入的 *.node.ts、*.probe.ts（同后缀的还有 Node 入口源码）：同一个包里某份 vitest 配置的 include 匹配（没写 include 时按 vitest 默认范围）；
// - *.spec.ts、*.selfhost.ts：某一份 Playwright 配置（或其中一个 project）的 testDir 包含它，同时 testMatch 匹配、testIgnore 不排除；
//   或被这样的文件用 import './x.spec.ts' 带入；
// - *.test.mjs：写在 package.json 脚本或 .github/workflows 的 node --test 命令里（node --check 等只检查语法，不算）。
// 只读配置文本，不启动测试工具：vitest 按环境条件加入的 include 算匹配，按条件加入的 exclude 不算排除。
// Playwright 配置与命令里读不懂的写法一律不算运行：宁可多报，也不漏报。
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
  return { mask, tokens }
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
    if (/^\s*\.\.\./.test(entry)) spreads.push(entry.trim().slice(3))
    // 简写 `testDir,` 与方法写法没有可读的值
    else if (key) props.set(key[1], key[2] ? [start + key[0].length, i] : [i, i])
    start = i + 1
  }
  return { props, spreads }
}

const PATTERN_KEY = /\btest(?:Dir|Match|Ignore)\b/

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
    unknown: !rest.trim() ? always.length === 0 : /[^\s,[\]]/.test(rest),
  }
}

const PLAYWRIGHT_DEFAULT_MATCH = '**/*.@(spec|test).?(c|m)[jt]s?(x)'

/**
 * 一份 Playwright 配置实际收集的范围，每个 project 一项：目录、匹配、排除成对，不跨配置汇总。
 * `...base` 沿用另一份配置；读不懂的部分不产生范围。
 * @returns {{ options: Record<string, unknown>, projects: Record<string, unknown>[] | null } | null}
 */
function playwrightConfig(file, read, exists, seen = []) {
  if (seen.includes(file) || !exists(file)) return null
  const source = maskSource(read(file))
  const { mask, tokens } = source
  const start = /\bexport\s+default\s+(?:defineConfig\s*\(\s*)?(?=\{)/.exec(mask)
  if (!start) return null
  const { props, spreads } = objectEntries(mask, start.index + start[0].length)

  const own = (entries) => {
    const options = {}
    const dir = entries.get('testDir')
    if (dir) {
      const token = tokens.find((item) => item.start >= dir[0] && item.end <= dir[1])
      const literal =
        token &&
        mask.slice(...dir).trim().length === token.end - token.start &&
        !/\$\{/.test(token.value)
      options.dir = literal ? posix.normalize(posix.join(dirname(file), token.value)) : null
    }
    for (const key of ['testMatch', 'testIgnore'])
      if (entries.has(key)) options[key] = readPatterns(source, entries.get(key))
    return options
  }

  let inherited = { options: { dir: dirname(file) }, projects: null }
  for (const spread of spreads) {
    if (/^\w+$/.test(spread)) {
      // import base from '…'，或 const { default: base } = await import('…')
      const from = new RegExp(
        `\\bimport\\s+${spread}\\s+from\\s+(?=['"])|\\bdefault:\\s*${spread}\\s*\\}\\s*=\\s*await\\s+import\\(\\s*(?=['"])`,
      ).exec(mask)
      const path = from && tokens.find((item) => item.start === from.index + from[0].length)?.value
      const base =
        path && playwrightConfig(posix.join(dirname(file), path), read, exists, [...seen, file])
      if (!base) return null
      inherited = base
    } else if (PATTERN_KEY.test(spread) || /\bprojects\b/.test(spread) || !spread.startsWith('('))
      return null
  }
  const options = { ...inherited.options, ...own(props) }

  const at = props.get('projects')
  if (!at) return { options, projects: inherited.projects }
  let [from, to] = at
  // projects: 本文件里的数组常量
  const name = /^\s*(\w+)\s*$/.exec(mask.slice(from, to))?.[1]
  const constant = name && new RegExp(`\\bconst\\s+${name}\\b[^=]*=\\s*(?=\\[)`).exec(mask)
  if (constant) {
    from = constant.index + constant[0].length
    to = closing(mask, from)
  }
  const projects = []
  for (let i = from; i < to; i++) {
    if (mask[i] !== '{') continue
    const project = objectEntries(mask, i)
    if (project.spreads.length === 0) projects.push(own(project.props))
    i = closing(mask, i) - 1
  }
  return { options, projects }
}

function playwrightRuns(file, read, exists) {
  const config = playwrightConfig(file, read, exists)
  if (!config) return []
  return (config.projects ?? [{}]).flatMap((project) => {
    const run = { ...config.options, ...project }
    if (!run.dir || run.testIgnore?.unknown) return []
    const match = run.testMatch
      ? [...run.testMatch.always, ...run.testMatch.conditional]
      : [PLAYWRIGHT_DEFAULT_MATCH]
    // 按环境排除的目录由自己写了 testDir 的 project 收集；沿用总目录的 project 按已排除算
    const ignore = run.testIgnore
      ? [...run.testIgnore.always, ...(project.dir ? [] : run.testIgnore.conditional)]
      : []
    return [{ dir: run.dir, match, ignore }]
  })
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
 * @returns {string[]} 没有配置运行的测试文件
 */
export function unmatchedTestFiles(files, read) {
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
  const runs = files
    .filter((file) => CONFIG_FILE.test(file) && read(file).includes("from '@playwright/test'"))
    .flatMap((file) => playwrightRuns(file, read, (path) => known.has(path)))
  const browserTests = files.filter((file) => PLAYWRIGHT_FILE.test(file))
  const collected = new Set(
    browserTests.filter((file) =>
      runs.some(
        ({ dir, match, ignore }) =>
          (dir === '.' || file.startsWith(`${dir}/`)) &&
          matchesAny(file, match) &&
          !matchesAny(file, ignore),
      ),
    ),
  )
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

  return files.filter(
    (file) =>
      (isVitestFile(file) && !byVitest(file)) ||
      (PLAYWRIGHT_FILE.test(file) && !collected.has(file)) ||
      (NODE_TEST_FILE.test(file) && !byNode(file)),
  )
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
  const missing = unmatchedTestFiles(files, (path) => readFileSync(join(root, path), 'utf8'))
  if (missing.length > 0) {
    console.error('以下测试文件没有任何配置会运行：')
    for (const file of missing) console.error(`  ${file}`)
    console.error(
      [
        '改法（确实不要的测试就删掉）：',
        '- *.test.ts(x)、*.node.ts、*.probe.ts：移到所在包 vitest 配置 include 覆盖的目录，或在 include 里加上它。',
        '- *.spec.ts、*.selfhost.ts：移到某份 Playwright 配置的 testDir 里，并让同一份配置的 testMatch 匹配、testIgnore 不排除。',
        '  testDir、testMatch、testIgnore 直接写字符串、正则或数组；沿用别的配置写 `...base`，变量和函数调用读不懂，按没有运行算。',
        '- *.test.mjs：写进 package.json 脚本或工作流的 `node --test <文件>`，--test 写在文件前面，一条命令写在一行里，前面不要 cd。',
      ].join('\n'),
    )
    process.exit(1)
  }
  console.log('测试文件归属检查通过')
}

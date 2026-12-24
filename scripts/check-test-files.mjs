#!/usr/bin/env node
// 每个测试文件都要有配置运行它，否则写了等于没写，也没有任何提示。逐个核对仓库里的测试文件：
// - *.test.ts(x)，以及从 vitest 导入的 *.node.ts、*.probe.ts（同后缀的还有 Node 入口源码）：同一个包里某份 vitest 配置的 include 匹配（没写 include 时按 vitest 默认范围）；
// - *.spec.ts、*.selfhost.ts：默认 Playwright 配置没有排除，或另一份 Playwright 配置的 testMatch 匹配；
// - *.test.mjs：package.json 的脚本或 .github/workflows 里写明用 node --test 运行。
// 只读配置文本，不启动 vitest：按环境条件加入的 include 算匹配，按条件加入的 exclude 不算排除。
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, matchesGlob, posix } from 'node:path'
import { isMain } from './lib/is-main.mjs'

const VITEST_FILE = /\.test\.tsx?$/
const VITEST_SPECIAL = /\.(?:node|probe)\.ts$/
const PLAYWRIGHT_FILE = /\.(?:spec|selfhost)\.ts$/
const NODE_TEST_FILE = /\.test\.[cm]?js$/
const CONFIG_FILE = /\.config\.ts$/
const PLAYWRIGHT_CONFIG = /^apps\/web\/(?:playwright(?:\.[\w-]+)?|e2e\/.+)\.config\.ts$/
const DEFAULT_PLAYWRIGHT = 'apps/web/playwright.config.ts'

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

/** Playwright 的 testMatch / testIgnore：正则或通配写法，对绝对路径匹配 */
function playwrightPatterns(source, key) {
  const text = stripComments(source)
  const at = new RegExp(`\\b${key}:\\s*`).exec(text)
  if (!at) return []
  const start = at.index + at[0].length
  const value =
    text[start] === '['
      ? withoutSpreads(balanced(text, start))
      : text.slice(start, text.indexOf('\n', start))
  return [
    ...[...value.matchAll(/(?:^|[\s,])\/((?:\\.|[^/\\\n])+)\/([a-z]*)/g)].map(
      (m) => new RegExp(m[1], m[2]),
    ),
    ...literals(value).map((glob) => (glob.startsWith('**/') ? glob : `**/${glob}`)),
  ]
}
const matchesAny = (path, patterns) =>
  patterns.some((pattern) =>
    typeof pattern === 'string' ? matchesGlob(path, pattern) : pattern.test(`/${path}`),
  )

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

  const playwright = files.filter((file) => PLAYWRIGHT_CONFIG.test(file))
  const ignored = playwrightPatterns(read(DEFAULT_PLAYWRIGHT), 'testIgnore')
  const matched = playwright.flatMap((file) => playwrightPatterns(read(file), 'testMatch'))
  const byPlaywright = (file) =>
    (file.startsWith('apps/web/e2e/') && file.endsWith('.spec.ts') && !matchesAny(file, ignored)) ||
    matchesAny(file, matched)

  const commands = files
    .filter((file) => /(?:^|\/)package\.json$|^\.github\/workflows\/.+\.ya?ml$/.test(file))
    .flatMap((file) =>
      [...read(file).matchAll(/[\w./*-]+\.test\.[cm]?js/g)].map((m) => ({
        dir: file.startsWith('.github/') ? '' : dirname(file).replace(/^\.$/, ''),
        glob: m[0],
      })),
    )
  const byNode = (file) => commands.some(({ dir, glob }) => matchesGlob(file, resolve(dir, glob)))

  return files.filter(
    (file) =>
      (isVitestFile(file) && !byVitest(file)) ||
      (PLAYWRIGHT_FILE.test(file) && !byPlaywright(file)) ||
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
      '改法：把文件移到已有配置覆盖的目录，或在所在包的 vitest 配置 include、Playwright 配置 testMatch、package.json 的 node --test 命令里加上它。',
    )
    process.exit(1)
  }
  console.log('测试文件归属检查通过')
}

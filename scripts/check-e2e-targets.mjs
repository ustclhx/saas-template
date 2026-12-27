#!/usr/bin/env node
// 只该在本机跑的 Playwright 配置要同时拒绝 STAGING_URL 与 PRODUCTION_URL，免得终端里残留的变量把写库、付款的用例带到线上。
// 每份配置用一行 `// e2e-target: <类别>` 写明能连哪里；没写就报错。再带着不该接受的变量逐份试加载，必须被拒绝。
// 试加载只执行配置文件本身，不启动 Playwright、开发服务器或浏览器；变量给的是保留的假域名，不发网络请求。
import { execFile, execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { dirname, join, posix, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isMain } from './lib/is-main.mjs'

/** 类别 → 必须拒绝的变量 */
const TARGETS = {
  'local-only': ['STAGING_URL', 'PRODUCTION_URL'],
  'staging-only': ['PRODUCTION_URL'],
  remote: [],
}
const FAKE_URL = 'https://example.invalid'
const FIX =
  '在文件开头写一行 `// e2e-target: local-only`（只限本机）、`staging-only`（可连预发）或 `remote`（预发和正式站都可连）'

/** 仓库里的全部 Playwright 配置：文件名、从 @playwright/test 导入 defineConfig，或沿用另一份配置，任一成立 */
export function playwrightConfigs(files, read) {
  const sources = new Map(
    files
      .filter((file) => /\.[cm]?[jt]s$/.test(file) && !/\.(?:test|spec|d)\.[cm]?[jt]s$/.test(file))
      .map((file) => [file, read(file)]),
  )
  const found = new Set(
    [...sources.keys()].filter(
      (file) =>
        /(?:^|\/)playwright[^/]*\.config\.[cm]?[jt]s$/.test(file) ||
        /\bimport\s*\{[^}]*\bdefineConfig\b[^}]*\}\s*from\s*['"]@playwright\/test['"]/.test(
          sources.get(file),
        ),
    ),
  )
  // Set 迭代时会接着走到新加入的文件，所以逐层沿用的也算
  for (const config of found)
    for (const [file, source] of sources)
      if (
        /\.config\.[cm]?[jt]s$/.test(file) &&
        [...source.matchAll(/(?:\bfrom|\bimport\(?)\s*['"](\.[^'"]+)['"]/g)].some(
          ([, path]) => posix.join(dirname(file), path) === config,
        )
      )
        found.add(file)
  return [...found].sort()
}

/**
 * @param {(file: string, variable: string) => Promise<string | null>} load 带着这个变量加载配置：返回报错文本，加载成功返回 null
 * @returns {Promise<string[]>} 问题清单
 */
export async function e2eTargetProblems(files, read, load) {
  const problems = []
  const trials = []
  for (const file of playwrightConfigs(files, read)) {
    const declared = [...read(file).matchAll(/^\/\/ e2e-target:[ \t]*(.*?)[ \t]*$/gm)]
    const target = declared[0]?.[1]
    if (declared.length === 0) problems.push(`${file}：没有写明能连哪里。${FIX}`)
    else if (declared.length > 1 || !Object.hasOwn(TARGETS, target))
      problems.push(`${file}：e2e-target 只能写一行，且只能是下面三种之一。${FIX}`)
    else for (const variable of TARGETS[target]) trials.push({ file, target, variable })
  }
  const results = new Array(trials.length)
  let next = 0
  const worker = async () => {
    while (next < trials.length) {
      const index = next++
      const { file, target, variable } = trials[index]
      const error = await load(file, variable)
      if (error === null)
        results[index] =
          `${file}：标为 ${target}，设了 ${variable} 却照常加载。在配置里调用 refuseRemote()（apps/web/e2e/local-only.ts）`
      // 因别的原因加载失败不算拒绝，否则少个依赖、缺个文件也会被当成有防护
      else if (!new RegExp(`; unset [A-Z_, ]*\\b${variable}\\b`).test(error))
        results[index] =
          `${file}：设了 ${variable} 时不是由 refuseRemote() 拒绝，而是报了别的错。把 refuseRemote() 放到读取文件和环境之前：${
            error
              .trim()
              .split('\n')
              .find((line) => /Error/.test(line)) ?? error.trim().slice(0, 200)
          }`
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, availableParallelism()) }, worker))
  return [...problems, ...results.filter(Boolean)]
}

/** 在独立进程里只带一个目标变量加载配置；不继承其他环境变量，免得终端里已有的值影响结论 */
export function loadConfig(root, file, variable) {
  const path = join(root, file)
  return new Promise((done) => {
    execFile(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        'await import(process.argv[1]); process.exit(0)',
        pathToFileURL(path).href,
      ],
      {
        cwd: dirname(path),
        env: { PATH: process.env.PATH, HOME: process.env.HOME, [variable]: FAKE_URL },
        timeout: 60_000,
      },
      (error, _stdout, stderr) => done(error ? stderr || error.message : null),
    )
  })
}

if (isMain(import.meta.url)) {
  const root = resolve(import.meta.dirname, '..')
  const files = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
    .split('\0')
    .filter((file) => file && existsSync(join(root, file)))
  const read = (file) => readFileSync(join(root, file), 'utf8')
  const problems = await e2eTargetProblems(files, read, (file, variable) =>
    loadConfig(root, file, variable),
  )
  for (const problem of problems) console.error(problem)
  if (problems.length > 0) process.exitCode = 1
  else console.log(`e2e 运行目标检查通过（${playwrightConfigs(files, read).length} 份配置）`)
}

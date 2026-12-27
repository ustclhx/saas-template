#!/usr/bin/env node
// 只该在本机跑的 Playwright 配置要同时拒绝 STAGING_URL 与 PRODUCTION_URL，能连预发的要拒绝把正式站填进 STAGING_URL，
// 免得终端里残留或填错的变量把写库、付款的用例带到线上。
// apps/web 下的 *.config.ts 都用一行 `// e2e-target: <类别>` 写明能连哪里（OTHER_CONFIGS 除外），没写就报错；
// 再带着不该接受的变量逐份试加载，必须被拒绝。
// 试加载会执行配置文件本身。前提：配置是仓库自己的代码，合并前有人审查，所以这里不限制它写文件或联网；
// 不启动 Playwright、开发服务器或浏览器，变量给的是保留的假域名。
import { execFile, execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { dirname, join, posix, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isMain } from './lib/is-main.mjs'

const FAKE_URL = 'https://example.invalid'
const REFUSE_REMOTE = 'refuseRemote()（apps/web/e2e/local-only.ts）'
const noStaging = { variable: 'STAGING_URL', value: FAKE_URL, guard: REFUSE_REMOTE }
const noProduction = { variable: 'PRODUCTION_URL', value: FAKE_URL, guard: REFUSE_REMOTE }
/** 把正式站填进 STAGING_URL；e2e/refuse-production.ts 始终把这个假域名当作正式站 */
const noProductionAsStaging = {
  variable: 'STAGING_URL',
  value: 'https://production.invalid',
  guard: 'refuseProductionAsStaging()（apps/web/e2e/refuse-production.ts）',
}
/** 类别 → 必须拒绝的变量、试加载时给的值与负责拒绝的函数 */
const TARGETS = {
  'local-only': [noStaging, noProduction],
  'staging-only': [noProduction, noProductionAsStaging],
  remote: [noProductionAsStaging],
}
/** 不是 Playwright 配置的 *.config.ts，按文件名列出；新工具的配置要加在这里 */
const OTHER_CONFIGS = /^(?:vite|vitest)(?:\.[\w-]+)*\.config\.ts$/
const FIX =
  '在文件开头写一行 `// e2e-target: local-only`（只限本机）、`staging-only`（可连预发）或 `remote`（预发和正式站都可连）'

/** apps/web 下的 Playwright 配置：按文件名约定，不看内容怎么写 */
export const playwrightConfigs = (files) =>
  files
    .filter(
      (file) =>
        file.startsWith('apps/web/') &&
        file.endsWith('.config.ts') &&
        !OTHER_CONFIGS.test(posix.basename(file)),
    )
    .sort()

/**
 * @param {(file: string, env: Record<string, string>) => Promise<string | null>} load 带着这个变量加载配置：返回报错文本，加载成功返回 null
 * @returns {Promise<string[]>} 问题清单
 */
export async function e2eTargetProblems(files, read, load) {
  const problems = []
  const trials = []
  for (const file of playwrightConfigs(files)) {
    const declared = [...read(file).matchAll(/^\/\/ e2e-target:[ \t]*(.*?)[ \t]*$/gm)]
    const target = declared[0]?.[1]
    if (declared.length === 0) problems.push(`${file}：没有写明能连哪里。${FIX}`)
    else if (declared.length > 1 || !Object.hasOwn(TARGETS, target))
      problems.push(`${file}：e2e-target 只能写一行，且只能是下面三种之一。${FIX}`)
    else for (const trial of TARGETS[target]) trials.push({ file, target, ...trial })
  }
  const results = new Array(trials.length)
  let next = 0
  const worker = async () => {
    while (next < trials.length) {
      const index = next++
      const { file, target, variable, value, guard } = trials[index]
      const error = await load(file, { [variable]: value })
      if (error === null)
        results[index] =
          `${file}：标为 ${target}，${variable} 设成 ${value} 却照常加载。在配置里调用 ${guard}`
      // 因别的原因加载失败不算拒绝，否则少个依赖、缺个文件也会被当成有防护
      else if (!new RegExp(`; unset [A-Z_, ]*\\b${variable}\\b`).test(error))
        results[index] =
          `${file}：${variable} 设成 ${value} 时不是由 ${guard}拒绝，而是报了别的错。把它放到读取文件和环境之前：${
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

/** 在独立进程里只带要试的变量加载配置；不继承其他环境变量，免得终端里已有的值影响结论 */
export function loadConfig(root, file, env) {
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
        env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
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
  const problems = await e2eTargetProblems(files, read, (file, env) => loadConfig(root, file, env))
  for (const problem of problems) console.error(problem)
  if (problems.length > 0) process.exitCode = 1
  else console.log(`e2e 运行目标检查通过（${playwrightConfigs(files).length} 份配置）`)
}

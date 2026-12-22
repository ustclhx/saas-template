// Worker 服务端预算（docs/ci.md §3）：web、jobs 两个 Worker 的生产构建产物 gzip 体积与本机启动耗时上限。
// 先用 `pnpm build` 的产物 `wrangler deploy --dry-run --outfile` 打出与上传内容相同的包（不从源码重新打包），
// 再用官方的 `wrangler check startup --worker` 在本机 workerd 里执行入口模块的顶层代码并记录 CPU 剖析；
// 体积与启动耗时按 wrangler 的同一算法从包与剖析文件算出。
// 上限在 scripts/worker-budget.json（单位 KiB 与毫秒，某个 Worker 写 null 只报告不检查）。
// 用法：先 `pnpm build`，再 `pnpm check:worker-budget`；加 `--report` 时通过预算也列出最大模块、来源包与启动耗时最多的脚本。
// 剖析文件写到 test-results/worker-budget/<worker>.cpuprofile（取启动耗时最小的那次）。
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { gzipSync } from 'node:zlib'
import { isMain } from './lib/is-main.mjs'

const root = resolve(import.meta.dirname, '..')

/** 平台限制：未压缩体积 64 MiB、启动 1 秒（https://developers.cloudflare.com/workers/platform/limits/ ，2026-12-18 核对） */
export const PLATFORM_SIZE_KIB = 64 * 1024
export const PLATFORM_STARTUP_MS = 1000

/**
 * web 入口顶层不能求值的来源包：只能经动态处理模块（apps/web/src/server/cloudflare/dynamic.ts，入口按需 import()）进入，
 * 预渲染静态页命中时新实例不为它们付启动成本。出现在入口模块的静态导入闭包里即失败。
 */
export const WEB_DYNAMIC_ONLY = [
  'better-auth',
  'kysely',
  'stripe',
  'react-dom',
  '@tanstack/start-server-core',
]

/**
 * 两个 Worker 的构建产物：web 用 Vite 生成的部署配置（已打包，no_bundle）；jobs 用 `wrangler deploy --outdir dist`
 * 打好的 dist/index.js 加 --no-bundle，不从源码重新打包（构建缓存命中的干净工作区没有插件生成文件，重新打包会失败）。
 * outDir 是产物目录，其中的 JS 与同名 .map 用于按来源包汇总（上传包里不带 source map）。
 */
export const WORKERS = {
  web: {
    dir: 'apps/web',
    config: 'dist/server/wrangler.json',
    script: null,
    outDir: 'dist/server',
    dynamicOnly: WEB_DYNAMIC_ONLY,
  },
  jobs: { dir: 'apps/jobs', config: null, script: 'dist/index.js', outDir: 'dist' },
}

/** 启动耗时在执行机之间、同一包多次之间波动很大（同一包 5 次 92–175 ms），测 3 次取最小值 */
export const STARTUP_RUNS = 3

/** 生成上传包的 wrangler 参数：有 script 时用构建产物并跳过打包 */
export function bundleArgs({ config, script }, bundleFile) {
  return [
    'deploy',
    ...(script ? [script, '--no-bundle'] : []),
    ...(config ? ['-c', config] : []),
    '--dry-run',
    `--outfile=${bundleFile}`,
  ]
}

const KIB = 1024

/** 解析 `wrangler deploy --outfile` 写出的 multipart 包（首行是 `--<boundary>`），与 wrangler 自己的解析一致 */
export async function parseWorkerBundle(buffer) {
  const firstLine = buffer.indexOf(10)
  const boundary = buffer.subarray(2, firstLine).toString().trim()
  const response = new Response(buffer, {
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
  })
  return response.formData()
}

/**
 * 包体积：与 wrangler deploy 打印 `Total Upload` 的算法相同——其余模块按包内顺序在前、入口模块
 * （metadata.main_module）在最后，拼接后整体 gzip；metadata 与 source map 不计入。
 * modules 是逐个模块的原始与 gzip 大小，用于列出最大的几个。
 */
export async function bundleSizes(form) {
  const metadata = form.get('metadata')
  const main = JSON.parse(
    typeof metadata === 'string' ? metadata : await metadata.text(),
  ).main_module
  const modules = []
  for (const [name, entry] of form.entries()) {
    if (name === 'metadata' || !(entry instanceof Blob)) continue
    if (entry.type === 'application/source-map') continue
    const bytes = Buffer.from(await entry.arrayBuffer())
    modules.push({ name, size: bytes.length, gzipSize: gzipSync(bytes).length, bytes })
  }
  const ordered = [
    ...modules.filter(({ name }) => name !== main),
    ...modules.filter(({ name }) => name === main),
  ]
  const all = Buffer.concat(ordered.map(({ bytes }) => bytes))
  return {
    size: all.length,
    gzipSize: gzipSync(all).length,
    // 拼接顺序（与 wrangler deploy 一致），测试据此核对，不依赖压缩结果
    order: ordered.map(({ name }) => name),
    modules: modules.map(({ bytes: _, ...module }) => module),
  }
}

/** 启动剖析摘要：与 wrangler 的 summarizeStartupProfile 相同，活跃时间 = 采样总时长 − (idle) */
export function summarizeProfile(profile) {
  const nodes = new Map(profile.nodes.map((node) => [node.id, node]))
  const samples = profile.samples ?? []
  let sampled = 0
  let idle = 0
  const byScript = new Map()
  for (const [index, delta] of (profile.timeDeltas ?? []).entries()) {
    sampled += delta
    const frame = nodes.get(samples[index])?.callFrame
    if (frame?.functionName === '(idle)') {
      idle += delta
      continue
    }
    // 按脚本文件汇总自身耗时：web 的分包名（如 assets/schemas-xxx.js）能看出是哪块代码
    const script = frame?.url ? frame.url.replace(/^.*?\/(?=assets\/|[^/]+$)/, '') : '(运行时)'
    byScript.set(script, (byScript.get(script) ?? 0) + delta)
  }
  return {
    activeMs: (sampled - idle) / 1000,
    byScript: [...byScript]
      .map(([script, micros]) => ({ script, ms: micros / 1000 }))
      .sort((a, b) => b.ms - a.ms),
  }
}

const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

/** source map 中的源文件归到包：node_modules 下按包名，仓库内按 packages/x、plugins/x、apps/x/src/<目录>/<子目录> */
export function sourceGroup(source) {
  if (/^[a-z][a-z\d+.-]*:/i.test(source)) return source.split('/').slice(0, 3).join('/')
  const path = source.replace(/\\/g, '/').replace(/\?.*$/, '')
  // pnpm 的目录名就是包名（`@scope+name@版本_…`）；包内自带的 source map 可能把路径指到 node_modules/src 这类不存在的位置
  const pnpm = path.match(/node_modules\/\.pnpm\/((?:@[^+/]+\+)?[^@/]+)@/)
  if (pnpm) return pnpm[1].replace('+', '/')
  const nm = path.lastIndexOf('node_modules/')
  if (nm >= 0) {
    const rest = path.slice(nm + 'node_modules/'.length).split('/')
    return rest[0]?.startsWith('@') ? `${rest[0]}/${rest[1]}` : (rest[0] ?? path)
  }
  const parts = path.replace(/^(?:\.\.?\/)+/, '').split('/')
  const index = parts.findIndex((part) => ['apps', 'packages', 'plugins'].includes(part))
  if (index < 0) return parts.slice(0, 2).join('/')
  const depth = parts[index] === 'apps' ? 5 : 2
  return parts.slice(index, index + Math.min(depth, parts.length - index - 1)).join('/')
}

/** 按 source map 把生成代码的字节数归到源包（原始字节，未压缩），找出是谁让包变大 */
export function bytesBySource(code, map, resolveSource = (source) => source) {
  const totals = new Map()
  const lines = code.split('\n')
  let source = 0
  for (const [lineIndex, mappingLine] of map.mappings.split(';').entries()) {
    const lineLength = Buffer.byteLength(lines[lineIndex] ?? '')
    const segments = []
    let column = 0
    for (const segment of mappingLine.split(',')) {
      if (!segment) continue
      const fields = []
      let value = 0
      let shift = 0
      for (const char of segment) {
        const digit = BASE64.indexOf(char)
        value += (digit & 31) << shift
        if (digit & 32) shift += 5
        else {
          fields.push(value & 1 ? -(value >>> 1) : value >>> 1)
          value = 0
          shift = 0
        }
      }
      column += fields[0]
      if (fields.length >= 4) source += fields[1]
      segments.push({ column, source: fields.length >= 4 ? source : -1 })
    }
    for (const [index, { column: start, source: sourceIndex }] of segments.entries()) {
      const end = segments[index + 1]?.column ?? lineLength
      if (sourceIndex < 0 || end <= start) continue
      const group = sourceGroup(resolveSource(map.sources[sourceIndex] ?? '(未知)'))
      totals.set(group, (totals.get(group) ?? 0) + end - start)
    }
  }
  return totals
}

/** 包内 JS 模块按源包汇总：读构建目录里同名文件及其 .map，没有 source map 的模块不计入 */
export function sourceTotals(modules, dir) {
  const totals = new Map()
  for (const { name } of modules) {
    const file = join(dir, name)
    if (!/\.[cm]?js$/.test(name) || !existsSync(`${file}.map`) || !existsSync(file)) continue
    let map
    try {
      map = JSON.parse(readFileSync(`${file}.map`, 'utf8'))
    } catch {
      continue
    }
    if (typeof map.mappings !== 'string' || !Array.isArray(map.sources)) continue
    // map 里的源文件路径相对 map 所在目录，换成相对仓库根，仓库内源码才能按 apps/packages/plugins 归类。
    // 不用 sourceRoot：wrangler 打包的 jobs 写的是输出目录名，叠加后路径反而错位
    const toRepo = (source) =>
      /^[a-z][a-z\d+.-]*:/i.test(source) ? source : relative(root, resolve(dirname(file), source))
    for (const [group, bytes] of bytesBySource(readFileSync(file, 'utf8'), map, toRepo))
      totals.set(group, (totals.get(group) ?? 0) + bytes)
  }
  return [...totals].map(([group, size]) => ({ group, size })).sort((a, b) => b.size - a.size)
}

const STATIC_IMPORT =
  /(?:^|[;\n}])\s*(?:import|export)\s*(?:[^'"();]*?\sfrom\s*)?["'](\.{1,2}\/[^"']+)["']/g

/**
 * 入口模块的静态导入闭包（不跟 `import()`）里出现的来源包：返回 group → 首个出现它的产物文件。
 * 按产物目录里的 .map 归类（sourceGroup），没有 source map 的块不计入。
 */
export function eagerSourceGroups(dir, main = 'index.js') {
  const groups = new Map()
  const seen = new Set()
  const pending = [main]
  while (pending.length > 0) {
    const file = pending.pop()
    if (seen.has(file) || !existsSync(join(dir, file))) continue
    seen.add(file)
    for (const [, specifier] of readFileSync(join(dir, file), 'utf8').matchAll(STATIC_IMPORT))
      pending.push(
        relative(dir, resolve(dir, dirname(file), specifier))
          .split('\\')
          .join('/'),
      )
    if (!existsSync(join(dir, `${file}.map`))) continue
    const map = JSON.parse(readFileSync(join(dir, `${file}.map`), 'utf8'))
    for (const source of map.sources ?? []) {
      const group = sourceGroup(source)
      if (!groups.has(group)) groups.set(group, file)
    }
  }
  return groups
}

/** 入口顶层不该出现的来源包（WORKERS.web.dynamicOnly），返回失败说明 */
export function eagerFailures(name, groups, dynamicOnly = []) {
  return dynamicOnly
    .filter((group) => groups.has(group))
    .map((group) => ({
      kind: 'eager',
      message: `${name} 入口顶层静态导入了 ${group}（在 ${groups.get(group)}）：静态请求在新实例上也要求值它。把引入它的导入移进 apps/web/src/server/cloudflare/dynamic.ts 的导入链（入口按需 import()），不要从 src/server.ts 或其静态依赖直接导入`,
    }))
}

/** 与上限比较，返回超出项 { kind: 'size' | 'startup', message }（空数组即通过）；budget 为 null 时只检查平台限制 */
export function budgetFailures(name, { sizeKiB, gzipKiB, startupMs }, budget) {
  const failures = []
  if (sizeKiB > PLATFORM_SIZE_KIB)
    failures.push({
      kind: 'size',
      message: `${name} 未压缩 ${sizeKiB.toFixed(2)} KiB，超过平台上限 ${PLATFORM_SIZE_KIB} KiB（64 MiB），部署会被拒绝`,
    })
  if (budget && gzipKiB > budget.gzipKiB)
    failures.push({
      kind: 'size',
      message: `${name} gzip ${gzipKiB.toFixed(2)} KiB，超出上限 ${budget.gzipKiB} KiB（scripts/worker-budget.json）`,
    })
  if (budget && startupMs > budget.startupMs)
    failures.push({
      kind: 'startup',
      message: `${name} 本机启动 ${startupMs.toFixed(1)} ms，超出上限 ${budget.startupMs} ms（scripts/worker-budget.json；平台上限 ${PLATFORM_STARTUP_MS} ms）`,
    })
  return failures
}

/** 读取并校验上限文件：每个 Worker 为 null 或 { gzipKiB, startupMs } 正数 */
export function readBudgets(file = join(root, 'scripts/worker-budget.json')) {
  const budgets = JSON.parse(readFileSync(file, 'utf8'))
  for (const name of Object.keys(WORKERS)) {
    const budget = budgets[name]
    if (budget === null) continue
    if (
      typeof budget !== 'object' ||
      !(budget.gzipKiB > 0) ||
      !(budget.startupMs > 0) ||
      Object.keys(budget).some((key) => !['gzipKiB', 'startupMs'].includes(key))
    )
      throw new Error(
        `${file}：${name} 应为 null 或 { "gzipKiB": 正数, "startupMs": 正数 }，实际为 ${JSON.stringify(budget)}`,
      )
  }
  return budgets
}

function wrangler(dir, args, bin = join(root, dir, 'node_modules/.bin/wrangler')) {
  const cwd = resolve(root, dir)
  const result = spawnSync(bin, args, {
    cwd,
    encoding: 'utf8',
    shell: process.platform === 'win32',
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false', FORCE_COLOR: '0' },
    maxBuffer: 64 * 1024 * 1024,
  })
  if (result.status !== 0) {
    const output = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim().split('\n').slice(-30)
    throw new Error(
      `${dir}: wrangler ${args.join(' ')} 失败（退出码 ${result.status}）\n${output.join('\n')}`,
    )
  }
}

/** 打包一次、测启动 runs 次；startupMs 取最小值，startupRuns 是每次的实测值，剖析文件保留最小的那次 */
export async function measure(name, worker, outDir, { runs = STARTUP_RUNS, bin } = {}) {
  const { dir, config } = worker
  const configArgs = config ? ['-c', config] : []
  const bundleFile = join(outDir, `${name}.bundle`)
  const profileFile = join(outDir, `${name}.cpuprofile`)
  wrangler(dir, bundleArgs(worker, bundleFile), bin)
  const sizes = await bundleSizes(await parseWorkerBundle(readFileSync(bundleFile)))
  let best = null
  const startupRuns = []
  for (let run = 0; run < runs; run += 1) {
    const runFile = join(outDir, `${name}.run${run}.cpuprofile`)
    wrangler(
      dir,
      ['check', 'startup', ...configArgs, `--worker=${bundleFile}`, `--outfile=${runFile}`],
      bin,
    )
    const text = readFileSync(runFile, 'utf8')
    rmSync(runFile)
    const profile = summarizeProfile(JSON.parse(text))
    startupRuns.push(profile.activeMs)
    if (!best || profile.activeMs < best.profile.activeMs) best = { profile, text }
  }
  writeFileSync(profileFile, best.text)
  return {
    sizeKiB: sizes.size / KIB,
    gzipKiB: sizes.gzipSize / KIB,
    startupMs: best.profile.activeMs,
    startupRuns,
    sizes,
    profile: best.profile,
    profileFile,
  }
}

const kib = (bytes) => `${(bytes / KIB).toFixed(1)} KiB`

function explainSize(name, sizes, dir, log) {
  log(`  ${name} 最大的上传模块（逐个 gzip）：`)
  for (const module of [...sizes.modules].sort((a, b) => b.gzipSize - a.gzipSize).slice(0, 10))
    log(`    · ${module.name}  gzip ${kib(module.gzipSize)}（原始 ${kib(module.size)}）`)
  const groups = sourceTotals(sizes.modules, dir).slice(0, 15)
  if (groups.length > 0) {
    log(`  ${name} JS 按来源包汇总（按 source map 计原始字节）：`)
    for (const { group, size } of groups) log(`    · ${group}  ${kib(size)}`)
  }
}

function explainStartup(name, { profile, profileFile }, log) {
  log(`  ${name} 启动时自身耗时最多的脚本（最快一次）：`)
  for (const { script, ms } of profile.byScript.slice(0, 10))
    log(`    · ${script}  ${ms.toFixed(1)} ms`)
  log(
    `  完整剖析：${profileFile}（拖进 Chrome DevTools 的 Performance 面板或用 VS Code 打开看火焰图）`,
  )
}

if (isMain(import.meta.url)) {
  const report = process.argv.includes('--report')
  const budgets = readBudgets()
  const outDir = join(root, 'test-results/worker-budget')
  mkdirSync(outDir, { recursive: true })
  let failed = false
  for (const [name, worker] of Object.entries(WORKERS)) {
    const result = await measure(name, worker, outDir)
    const budget = budgets[name]
    console.log(
      `${name}：gzip ${result.gzipKiB.toFixed(2)} KiB${budget ? ` / 上限 ${budget.gzipKiB} KiB` : ''}，` +
        `未压缩 ${result.sizeKiB.toFixed(2)} KiB / 平台上限 ${PLATFORM_SIZE_KIB} KiB；` +
        `本机启动 ${result.startupMs.toFixed(1)} ms${budget ? ` / 上限 ${budget.startupMs} ms` : ''}` +
        `（${STARTUP_RUNS} 次取最小，各次 ${result.startupRuns.map((ms) => ms.toFixed(1)).join(' / ')} ms）`,
    )
    const dir = join(root, worker.dir, worker.outDir)
    const failures = [
      ...budgetFailures(name, result, budget),
      ...eagerFailures(name, eagerSourceGroups(dir), worker.dynamicOnly),
    ]
    if (failures.length > 0) failed = true
    for (const { message } of failures) console.error(`Worker 预算检查失败：${message}`)
    if (report || failures.some(({ kind }) => kind === 'size'))
      explainSize(name, result.sizes, dir, failures.length > 0 ? console.error : console.log)
    if (report || failures.some(({ kind }) => kind === 'startup'))
      explainStartup(name, result, failures.length > 0 ? console.error : console.log)
  }
  if (failed) {
    console.error(
      '查谁变大了：在本分支与 main 上分别 `pnpm build && pnpm check:worker-budget --report`，对比两份列表；' +
        '体积多出来的包改为按需 import() 或换更小的库，启动耗时多出来的顶层代码移进请求处理函数或构建期。' +
        '确属必要的增长，在同一 PR 调高 scripts/worker-budget.json 并在说明里写明原因（docs/ci.md §3）。',
    )
    process.exitCode = 1
  }
}

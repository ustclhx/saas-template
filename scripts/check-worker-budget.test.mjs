import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import {
  budgetFailures,
  bundleArgs,
  bundleSizes,
  bytesBySource,
  eagerFailures,
  eagerSourceGroups,
  measure,
  PLATFORM_SIZE_KIB,
  parseWorkerBundle,
  readBudgets,
  sourceGroup,
  summarizeProfile,
  WEB_DYNAMIC_ONLY,
  WORKERS,
} from './check-worker-budget.mjs'

/** 与 `wrangler deploy --outfile` 相同的 multipart 包 */
async function bundle(entries) {
  const form = new FormData()
  for (const [name, content, type] of entries)
    form.append(name, new Blob([content], { type }), name)
  return Buffer.from(await new Response(form).arrayBuffer())
}

test('包体积按 wrangler deploy 的算法：其余模块在前、入口在最后，不含 metadata 与 source map', async () => {
  const index = 'import "./assets/a.js"\nexport default { fetch() { return new Response("ok") } }\n'
  const a = 'export const a = "a".repeat(1000)\n'
  const b = 'export const b = [1, 2, 3].map(String)\n'
  const wasm = Buffer.from([0, 97, 115, 109, 1, 0, 0, 0])
  const sizes = await bundleSizes(
    await parseWorkerBundle(
      await bundle([
        ['metadata', '{"main_module":"index.js"}', 'application/json'],
        ['index.js', index, 'application/javascript+module'],
        ['assets/a.js', a, 'application/javascript+module'],
        ['assets/b.js', b, 'application/javascript+module'],
        ['assets/x.wasm', wasm, 'application/wasm'],
        ['index.js.map', '{"version":3}', 'application/source-map'],
      ]),
    ),
  )
  const joined = Buffer.concat([Buffer.from(a), Buffer.from(b), wasm, Buffer.from(index)])
  assert.equal(sizes.size, joined.length)
  assert.equal(sizes.gzipSize, gzipSync(joined).length)
  // 直接核对拼接顺序：入口在最后，metadata 与 source map 不参与（不依赖压缩结果碰巧不同）
  assert.deepEqual(sizes.order, ['assets/a.js', 'assets/b.js', 'assets/x.wasm', 'index.js'])
  assert.deepEqual(
    sizes.modules.map(({ name }) => name),
    ['index.js', 'assets/a.js', 'assets/b.js', 'assets/x.wasm'],
  )
})

test('jobs 用构建产物生成上传包（--no-bundle），web 用 Vite 写出的部署配置', () => {
  assert.deepEqual(bundleArgs(WORKERS.jobs, '/tmp/jobs.bundle'), [
    'deploy',
    'dist/index.js',
    '--no-bundle',
    '--dry-run',
    '--outfile=/tmp/jobs.bundle',
  ])
  assert.deepEqual(bundleArgs(WORKERS.web, '/tmp/web.bundle'), [
    'deploy',
    '-c',
    'dist/server/wrangler.json',
    '--dry-run',
    '--outfile=/tmp/web.bundle',
  ])
})

test('只有构建产物、没有源码与生成文件时也能测出体积与启动耗时', { timeout: 120_000 }, async () => {
  // 模拟构建缓存命中的干净工作区：wrangler 配置的 main 指向不存在的源码，只有 dist/index.js
  const dir = mkdtempSync(join(tmpdir(), 'worker-budget-artifact-'))
  writeFileSync(
    join(dir, 'wrangler.jsonc'),
    JSON.stringify({
      name: 'artifact-only',
      main: './src/index.ts',
      compatibility_date: '2026-01-01',
    }),
  )
  mkdirSync(join(dir, 'dist'))
  const code =
    'const table = Array.from({ length: 1000 }, (_, i) => i * 2)\n' +
    'export default { fetch() { return new Response(String(table.length)) } }\n'
  writeFileSync(join(dir, 'dist/index.js'), code)
  const out = join(dir, 'out')
  mkdirSync(out)
  const result = await measure(
    'artifact',
    { dir, config: null, script: 'dist/index.js', outDir: 'dist' },
    out,
    {
      runs: 2,
      bin: fileURLToPath(new URL('../apps/jobs/node_modules/.bin/wrangler', import.meta.url)),
    },
  )
  assert.equal(result.sizes.size, Buffer.byteLength(code))
  assert.equal(result.startupRuns.length, 2)
  assert.equal(result.startupMs, Math.min(...result.startupRuns))
  assert.ok(existsSync(result.profileFile))
})

test('启动耗时取活跃时间（去掉 idle），并按脚本汇总自身耗时', () => {
  const profile = {
    nodes: [
      { id: 1, callFrame: { functionName: '(root)', url: '' } },
      { id: 2, callFrame: { functionName: '(idle)', url: '' } },
      {
        id: 3,
        callFrame: { functionName: 'init', url: 'Users/me/repo/apps/web/assets/schemas-x.js' },
      },
      { id: 4, callFrame: { functionName: '', url: 'Users/me/repo/apps/web/index.js' } },
    ],
    samples: [2, 3, 3, 4],
    timeDeltas: [50_000, 30_000, 20_000, 5_000],
  }
  const summary = summarizeProfile(profile)
  assert.equal(summary.activeMs, 55)
  assert.deepEqual(summary.byScript, [
    { script: 'assets/schemas-x.js', ms: 50 },
    { script: 'index.js', ms: 5 },
  ])
})

test('源文件按包归类', () => {
  assert.equal(
    sourceGroup('node_modules/.pnpm/@scope+pkg@1.0.0_x/node_modules/@scope/pkg/dist/a.js'),
    '@scope/pkg',
  )
  // 包自带 source map 指向不存在的 node_modules/src 时仍按 pnpm 目录名归类
  assert.equal(
    sourceGroup('node_modules/.pnpm/drizzle-orm@0.45.3_abc/node_modules/src/entity.ts'),
    'drizzle-orm',
  )
  assert.equal(sourceGroup('node_modules/zod/v4/core.js'), 'zod')
  assert.equal(sourceGroup('packages/billing/src/stripe/client.ts'), 'packages/billing')
  assert.equal(sourceGroup('apps/web/src/features/ai/chat.ts'), 'apps/web/src/features/ai')
  assert.equal(sourceGroup('apps/jobs/src/index.ts'), 'apps/jobs/src')
  assert.equal(sourceGroup('https://example.com/lib/x.js'), 'https://example.com')
})

test('按 source map 把生成代码的字节归到源包', () => {
  // 第一行：0-5 列来自 sources[0]，5-12 列来自 sources[1]；第二行整行来自 sources[0]
  const code = 'aaaaabbbbbbb\ncccc'
  const map = {
    sources: ['node_modules/zod/a.js', 'packages/db/src/b.ts'],
    // AAAA = [0,0,0,0]；KCAA = [5,+1,0,0]；第二行 ADAA = [0,-1,0,0]
    mappings: 'AAAA,KCAA;ADAA',
  }
  assert.deepEqual(Object.fromEntries(bytesBySource(code, map)), { zod: 9, 'packages/db': 7 })
})

test('超限说明写出当前值与上限，null 只查平台限制', () => {
  const result = { sizeKiB: 1000, gzipKiB: 300.5, startupMs: 120.25 }
  assert.deepEqual(budgetFailures('web', result, { gzipKiB: 400, startupMs: 200 }), [])
  const failures = budgetFailures('web', result, { gzipKiB: 300, startupMs: 100 })
  assert.deepEqual(
    failures.map(({ kind }) => kind),
    ['size', 'startup'],
  )
  assert.match(failures[0].message, /gzip 300\.50 KiB，超出上限 300 KiB/)
  assert.match(failures[1].message, /本机启动 120\.3 ms，超出上限 100 ms/)
  assert.deepEqual(budgetFailures('web', result, null), [])
  assert.equal(
    budgetFailures('web', { ...result, sizeKiB: PLATFORM_SIZE_KIB + 1 }, null)[0].kind,
    'size',
  )
})

test('上限文件：仓库内的值有效，写错形状时报出是哪个 Worker', () => {
  const budgets = readBudgets()
  for (const name of ['web', 'jobs']) assert.ok(budgets[name] === null || budgets[name].gzipKiB > 0)
  const dir = mkdtempSync(join(tmpdir(), 'worker-budget-'))
  const file = join(dir, 'budget.json')
  writeFileSync(file, JSON.stringify({ web: null, jobs: { gzipKiB: 100 } }))
  assert.throws(() => readBudgets(file), /jobs 应为 null/)
  writeFileSync(file, JSON.stringify({ web: null, jobs: null }))
  assert.deepEqual(readBudgets(file), { web: null, jobs: null })
})

test('web 入口的静态导入闭包不跟 import()，动态专用的包出现在顶层即失败并指出所在产物', () => {
  const dir = mkdtempSync(join(tmpdir(), 'worker-eager-'))
  mkdirSync(join(dir, 'assets'))
  const chunk = (file, code, sources) => {
    writeFileSync(join(dir, file), code)
    writeFileSync(join(dir, `${file}.map`), JSON.stringify({ version: 3, sources, mappings: '' }))
  }
  chunk(
    'index.js',
    'import { a } from "./assets/env.js";\nexport * from "./assets/classes.js";\n' +
      'const d = () => import("./assets/dynamic.js");',
    ['../../src/server.ts'],
  )
  chunk('assets/env.js', 'import "./zod.js";export const a = 1', ['../../../node_modules/zod/a.js'])
  chunk('assets/zod.js', '', ['../../../node_modules/zod/b.js'])
  chunk('assets/classes.js', '', [
    '../../../node_modules/.pnpm/agents@1.0.0/node_modules/agents/x.js',
  ])
  chunk('assets/dynamic.js', 'import "./auth.js"', ['../../src/server/cloudflare/dynamic.ts'])
  chunk('assets/auth.js', '', [
    '../../../node_modules/.pnpm/better-auth@1.7.7/node_modules/better-auth/a.js',
  ])

  const groups = eagerSourceGroups(dir)
  assert.deepEqual([...groups.keys()].sort(), ['agents', 'src/server.ts', 'zod'])
  assert.deepEqual(eagerFailures('web', groups, WEB_DYNAMIC_ONLY), [])
  assert.deepEqual(WORKERS.web.dynamicOnly, WEB_DYNAMIC_ONLY)

  // 入口顶层直接导入认证块：报出包名与所在产物
  writeFileSync(join(dir, 'index.js'), 'import "./assets/auth.js";')
  const [failure, ...rest] = eagerFailures('web', eagerSourceGroups(dir), WEB_DYNAMIC_ONLY)
  assert.equal(rest.length, 0)
  assert.equal(failure.kind, 'eager')
  assert.match(failure.message, /web 入口顶层静态导入了 better-auth（在 assets\/auth\.js）/)
  assert.match(failure.message, /server\/cloudflare\/dynamic\.ts/)
})

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
  entryExports,
  exportFailures,
  localClassBindings,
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

/** 产物目录夹具：每块写代码与 source map（sources 为 null 时不写 map） */
function chunks(t) {
  const dir = mkdtempSync(join(tmpdir(), 'worker-eager-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'assets'))
  return {
    dir,
    chunk(file, code, sources) {
      writeFileSync(join(dir, file), code)
      if (sources)
        writeFileSync(
          join(dir, `${file}.map`),
          JSON.stringify({ version: 3, sources, mappings: '' }),
        )
    },
  }
}

test('web 入口的静态导入闭包不跟 import()，动态专用的包出现在顶层即失败并给出源文件与导入链', (t) => {
  const { dir, chunk } = chunks(t)
  chunk(
    'index.js',
    'import { a } from "./assets/env.js";\nexport * from "./assets/classes.js";\n' +
      'const d = () => import("./assets/dynamic.js");',
    ['../../src/server.ts'],
  )
  chunk('assets/env.js', 'import "./zod.js";export const a = 1', [
    '../../../src/server/cloudflare/env.ts',
    '../../../node_modules/zod/a.js',
  ])
  chunk('assets/zod.js', '', ['../../../node_modules/zod/b.js'])
  chunk('assets/classes.js', '', [
    '../../../node_modules/.pnpm/agents@1.0.0/node_modules/agents/x.js',
  ])
  chunk('assets/dynamic.js', 'import "./auth.js"', ['../../src/server/cloudflare/dynamic.ts'])
  chunk('assets/auth.js', '', [
    '../../../node_modules/.pnpm/better-auth@1.7.7/node_modules/better-auth/a.js',
  ])
  // 打包器运行时辅助块没有 source map，不算缺映射
  chunk('assets/rolldown-runtime-abc.js', 'export const r = 1', null)
  writeFileSync(
    join(dir, 'index.js'),
    `import { r } from "./assets/rolldown-runtime-abc.js";\n${readFileSync(join(dir, 'index.js'), 'utf8')}`,
  )

  const eager = eagerSourceGroups(dir)
  assert.deepEqual(
    [...eager.groups.keys()].sort(),
    ['agents', 'src/server', 'src/server.ts', 'zod'].sort(),
  )
  assert.deepEqual(eager.missingMaps, [])
  assert.deepEqual(eagerFailures('web', eager, WEB_DYNAMIC_ONLY), [])
  assert.deepEqual(WORKERS.web.dynamicOnly, WEB_DYNAMIC_ONLY)

  // 经中间块用压缩写法导入认证块：报出包名、源文件与入口到它的导入链
  writeFileSync(join(dir, 'assets/env.js'), 'import{a as b}from"./auth.js";export const a=1')
  const [failure, ...rest] = eagerFailures('web', eagerSourceGroups(dir), WEB_DYNAMIC_ONLY)
  assert.equal(rest.length, 0)
  assert.equal(failure.kind, 'eager')
  assert.match(
    failure.message,
    /web 入口顶层静态导入了 better-auth（源文件 [^）]*better-auth\/a\.js）/,
  )
  assert.match(
    failure.message,
    /导入链：index\.js（[^）]*\/src\/server\.ts） → assets\/env\.js（[^）]*\/src\/server\/cloudflare\/env\.ts） → assets\/auth\.js/,
  )
  assert.match(failure.message, /server\/cloudflare\/dynamic\.ts/)
})

test('字符串与模板字符串里的导入文本不算静态导入；缺 source map 的块明确报错', (t) => {
  const { dir, chunk } = chunks(t)
  chunk(
    'index.js',
    'const doc = `\nimport "./assets/auth.js";\nexport * from "./assets/auth.js"\n`;\n' +
      'const s = \'import "./assets/auth.js"\';\nimport "./assets/plain.js";',
    ['../../src/server.ts'],
  )
  chunk('assets/auth.js', '', [
    '../../../node_modules/.pnpm/better-auth@1.7.7/node_modules/better-auth/a.js',
  ])
  chunk('assets/plain.js', 'export const p = 1', null)
  const eager = eagerSourceGroups(dir)
  assert.equal(eager.groups.has('better-auth'), false)
  assert.deepEqual(eager.missingMaps, ['assets/plain.js'])
  const failures = eagerFailures('web', eager, WEB_DYNAMIC_ONLY)
  assert.equal(failures.length, 1)
  assert.match(failures[0].message, /assets\/plain\.js 没有 source map/)
})

test('入口具名导出只能是本 Worker 绑定的类，跟随入口的 export *', (t) => {
  const { dir, chunk } = chunks(t)
  chunk(
    'index.js',
    'export * from "./assets/classes.js";\nclass Local {}\nexport { Local as RoomObject };\n' +
      'export default { fetch() {} }',
    [],
  )
  chunk('assets/classes.js', 'export class AgentConversation {}\nexport function setup() {}', [])
  const bindings = localClassBindings({
    durable_objects: { bindings: [{ name: 'A', class_name: 'AgentConversation' }] },
    workflows: [{ binding: 'W', class_name: 'Remote', script_name: 'jobs' }],
    env: {
      production: { durable_objects: { bindings: [{ name: 'R', class_name: 'RoomObject' }] } },
    },
  })
  assert.deepEqual(bindings, [
    { env: '顶层', kind: 'Durable Object', binding: 'A', className: 'AgentConversation' },
    { env: 'production', kind: 'Durable Object', binding: 'R', className: 'RoomObject' },
  ])
  const exported = entryExports(dir, 'index.js')
  assert.deepEqual([...exported].sort(), ['AgentConversation', 'RoomObject', 'setup'])
  const failures = exportFailures('web', exported, bindings)
  assert.equal(failures.length, 1)
  assert.equal(failures[0].kind, 'exports')
  assert.match(failures[0].message, /web 入口具名导出了 setup，它不是本 Worker 绑定/)
})

test('每个环境的本地类绑定都要在入口具名导出：default 导出报缺，export * 转导出通过，跨 Worker 绑定不查', (t) => {
  const { dir, chunk } = chunks(t)
  // 跨 Worker 绑定写在顶层与 production，本地绑定只写在额外的 preview 环境
  const config = {
    durable_objects: { bindings: [{ name: 'ROOM', class_name: 'Room', script_name: 'rooms' }] },
    workflows: [{ binding: 'FLOW', class_name: 'Flow', script_name: 'jobs' }],
    env: {
      production: {
        durable_objects: {
          bindings: [{ name: 'ROOM', class_name: 'Room', script_name: 'rooms-production' }],
        },
      },
      preview: {
        durable_objects: { bindings: [{ name: 'ROOM', class_name: 'Room' }] },
        workflows: [{ binding: 'FLOW', class_name: 'Flow' }],
      },
    },
  }
  const bindings = localClassBindings(config)

  // 只有 default 导出：export * 不转发 default，按缺类报出环境、绑定名、类名与改法
  chunk('index.js', 'export default class Room {}', [])
  const missing = exportFailures('jobs', entryExports(dir, 'index.js'), bindings)
  assert.deepEqual(
    missing.map(({ kind }) => kind),
    ['exports', 'exports'],
  )
  assert.match(
    missing[0].message,
    /jobs 的 wrangler 配置（环境 preview）里 Durable Object 绑定 ROOM 使用类 Room，但构建产物入口没有具名导出它/,
  )
  assert.match(missing[0].message, /entries\.jobs.*export class Room.*script_name/)
  assert.match(missing[1].message, /（环境 preview）里 Workflow 绑定 FLOW 使用类 Flow/)

  // 经 export * from 转导出的具名类：通过
  chunk('index.js', 'export * from "./assets/room.js";\nexport default { fetch() {} }', [])
  chunk('assets/room.js', 'export class Room {}\nclass F {}\nexport { F as Flow }', [])
  assert.deepEqual(exportFailures('jobs', entryExports(dir, 'index.js'), bindings), [])

  // 只有跨 Worker 绑定（去掉 preview 环境）：入口不导出类也通过
  const remoteOnly = localClassBindings({ ...config, env: { production: config.env.production } })
  assert.deepEqual(remoteOnly, [])
  chunk('index.js', 'export default { fetch() {} }', [])
  assert.deepEqual(exportFailures('web', entryExports(dir, 'index.js'), remoteOnly), [])
})

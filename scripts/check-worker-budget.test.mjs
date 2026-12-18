import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { gzipSync } from 'node:zlib'
import {
  budgetFailures,
  bundleSizes,
  bytesBySource,
  PLATFORM_SIZE_KIB,
  parseWorkerBundle,
  readBudgets,
  sourceGroup,
  summarizeProfile,
} from './check-worker-budget.mjs'

/** 与 `wrangler deploy --outfile` 相同的 multipart 包 */
async function bundle(entries) {
  const form = new FormData()
  for (const [name, content, type] of entries)
    form.append(name, new Blob([content], { type }), name)
  return Buffer.from(await new Response(form).arrayBuffer())
}

test('包体积按 wrangler 的算法：除 source map 外整体拼接后 gzip', async () => {
  const index = 'export default { fetch() { return new Response("ok") } }\n'.repeat(20)
  const chunk = 'export const big = "x".repeat(1000)\n'
  const sizes = await bundleSizes(
    await parseWorkerBundle(
      await bundle([
        ['metadata', '{"main_module":"index.js"}', 'application/json'],
        ['index.js', index, 'application/javascript+module'],
        ['assets/chunk.js', chunk, 'application/javascript+module'],
        ['index.js.map', '{"version":3}', 'application/source-map'],
      ]),
    ),
  )
  const joined = Buffer.from(`{"main_module":"index.js"}${index}${chunk}`)
  assert.equal(sizes.size, joined.length)
  assert.equal(sizes.gzipSize, gzipSync(joined).length)
  assert.deepEqual(
    sizes.modules.map(({ name }) => name),
    ['metadata', 'index.js', 'assets/chunk.js'],
  )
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

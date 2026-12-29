import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { checkCleanupScope, findScopeProblems, isTestFile } from './check-cleanup-scope.mjs'

const inTest = (...source) =>
  findScopeProblems(source.join('\n')).map((p) => `${p.reason}:${p.line}`)
const inProduction = (...source) =>
  findScopeProblems(source.join('\n'), { test: false }).map((p) => `${p.reason}:${p.line}`)

test('测试中不限范围的调用被拦下，带范围或注明原因的豁免放行', () => {
  assert.deepEqual(
    inTest(
      'await cleanupExpiredWorkspaces(a.db)',
      'await cleanupExpiredWorkspaces(a.db, { batchSize: 1 })',
      'await cleanupExpiredWorkspaces(a.db, { workspaceIds: [id] })',
      'await cleanupExpiredWorkspaces(db, {',
      '  retentionDays,',
      '  workspaceIds: [owner.workspaceId],',
      '})',
      '// cleanup-scope: unscoped-ok 上限为 0',
      'await cleanupExpiredWorkspaces(db, { workspaceCap: 0 })',
      'await cleanupExpiredWorkspaces(db, options)',
    ),
    ['unscoped:1', 'unscoped:2', 'unscoped:10'],
  )
})

test('workspaceIds 为 undefined 等于不限范围', () => {
  assert.deepEqual(
    inTest(
      'await cleanupExpiredWorkspaces(db, { workspaceIds: undefined })',
      'await cleanupExpiredWorkspaces(db, { batchSize: 1, workspaceIds: void 0 })',
      'await cleanupExpiredWorkspaces(db, { workspaceIds: ids })',
    ),
    ['undefined-scope:1', 'undefined-scope:2'],
  )
})

test('豁免注释必须写明原因', () => {
  assert.deepEqual(
    inTest(
      '// cleanup-scope: unscoped-ok',
      'await cleanupExpiredWorkspaces(db, { workspaceCap: 0 })',
      '// cleanup-scope: unscoped-ok   ',
      'await cleanupExpiredWorkspaces(db, { workspaceCap: 0 })',
      '// cleanup-scope: unscoped-ok 只观察 SQL',
      'await cleanupExpiredWorkspaces(db, { workspaceCap: 0 })',
    ),
    ['allow-without-reason:2', 'allow-without-reason:4'],
  )
})

test('脱离调用括号的引用被拦下：赋值、属性值、call/apply/bind', () => {
  assert.deepEqual(
    inTest(
      'const purge = cleanupExpiredWorkspaces',
      'let fn; fn = cleanupExpiredWorkspaces',
      'const jobs = { run: cleanupExpiredWorkspaces }',
      'await cleanupExpiredWorkspaces.call(null, db)',
      'await cleanupExpiredWorkspaces.apply(null, [db])',
      'const bound = cleanupExpiredWorkspaces.bind(null, db)',
    ),
    ['reference:1', 'reference:2', 'reference:3', 'reference:4', 'reference:5', 'reference:6'],
  )
})

test('mock、断言、比较与函数定义不算引用；字符串里的括号不影响参数范围', () => {
  assert.deepEqual(
    inTest(
      "vi.mock('@saas/auth', () => ({ cleanupExpiredWorkspaces: vi.fn() }))",
      'vi.mocked(cleanupExpiredWorkspaces).mockRejectedValue(new Error("x"))',
      'expect(cleanupExpiredWorkspaces).toHaveBeenCalled()',
      'if (fn === cleanupExpiredWorkspaces) {}',
      'const f: typeof cleanupExpiredWorkspaces = vi.fn()',
      'export async function cleanupExpiredWorkspaces(db, opts) {}',
      "await cleanupExpiredWorkspaces(db, { label: ')', workspaceIds: [id] })",
    ),
    [],
  )
})

test('改名导入会绕过检查，直接拒绝', () => {
  assert.deepEqual(inTest("import { cleanupExpiredWorkspaces as purge } from '@saas/auth'"), [
    'alias:0',
  ])
})

test('生产代码不得传 workspaceIds；不传与函数定义放行', () => {
  assert.deepEqual(
    inProduction(
      'export async function cleanupExpiredWorkspaces(db, { workspaceIds } = {}) {}',
      'await cleanupExpiredWorkspaces(db, { cleanupShareCards })',
      'await cleanupExpiredWorkspaces(db, { workspaceIds: [id] })',
      'await cleanupExpiredWorkspaces(db, {',
      '  workspaceIds,',
      '})',
      'const purge = cleanupExpiredWorkspaces',
    ),
    ['production-scope:3', 'production-scope:4'],
  )
})

test('只按测试文件规则扫描测试', () => {
  assert.ok(isTestFile('packages/auth/test/ai-content-cleanup.test.ts'))
  assert.ok(isTestFile('apps/web/e2e/fixtures.ts'))
  assert.ok(isTestFile('packages/auth/probe/cleanup.probe.ts'))
  assert.ok(!isTestFile('apps/jobs/src/cron/workspace-cleanup.ts'))
})

test('cleanupFiles 与 retryDeletionCleanup 按各自的范围选项检查，规则与口子封堵相同', () => {
  const named = (problems) => problems.map((p) => `${p.name}:${p.reason}:${p.line}`)
  assert.deepEqual(
    named(
      findScopeProblems(
        [
          'await cleanupFiles(db, storage)',
          'await cleanupFiles(db, storage, { workspaceIds: [ws] })',
          'await cleanupFiles(db, storage, { workspaceIds: undefined })',
          'await cleanupFiles(db, storage, options)',
          '// cleanup-scope: unscoped-ok 对象上限为 0',
          'await cleanupFiles(db, storage, { objectCap: 0 })',
          '// cleanup-scope: unscoped-ok',
          'await cleanupFiles(db, storage, { objectCap: 0 })',
          'const run = cleanupFiles',
          'await retryDeletionCleanup(db, kv)',
          'await retryDeletionCleanup(db, kv, { workspaceIds: [ws] })',
          'await retryDeletionCleanup(db, kv, { manifestIds: [id] })',
          'await retryDeletionCleanup(db, kv, { manifestIds: void 0 })',
          'await retryDeletionCleanup.call(null, db, kv)',
          "import { retryDeletionCleanup as retry } from '@saas/auth'",
        ].join('\n'),
      ),
    ),
    [
      'cleanupFiles:reference:9',
      'cleanupFiles:unscoped:1',
      'cleanupFiles:undefined-scope:3',
      'cleanupFiles:unscoped:4',
      'cleanupFiles:allow-without-reason:8',
      'retryDeletionCleanup:alias:0',
      'retryDeletionCleanup:reference:14',
      'retryDeletionCleanup:unscoped:10',
      'retryDeletionCleanup:unscoped:11',
      'retryDeletionCleanup:undefined-scope:13',
    ],
  )
  assert.deepEqual(
    inProduction(
      'const { guard } = await cleanupFiles(context.db.business(), files)',
      'await cleanupFiles(db, files, { workspaceIds: [id] })',
      'await retryDeletionCleanup(context.db.business(), context.cache)',
      'await retryDeletionCleanup(db, kv, { manifestIds })',
    ),
    ['production-scope:2', 'production-scope:4'],
  )
})

test('src/node 下或 .node.ts 文件从 vitest 做值导入时按测试规则检查', () => {
  assert.ok(isTestFile('apps/web/src/node/storage-http.node.ts', "import { it } from 'vitest'"))
  assert.ok(isTestFile('apps/web/src/node/helper.ts', "import { expect, it } from 'vitest'"))
  assert.ok(isTestFile('apps/jobs/src/smtp.node.ts', "import * as vitest from 'vitest'"))
  assert.ok(
    isTestFile(
      'apps/web/src/node/sentry-http.node.ts',
      ['import { type TestContext,', '  beforeAll,', "} from 'vitest'"].join('\n'),
    ),
  )
  assert.ok(
    !isTestFile('apps/web/src/node/runtime.ts', "import { defineConfig } from 'vitest/config'"),
  )
  assert.ok(
    !isTestFile(
      'apps/jobs/src/cron/files-cleanup.ts',
      "import { cleanupFiles } from '@saas/storage'",
    ),
  )
})

test('只导入 vitest 类型、或不在 src/node 与 .node.ts 的文件仍按生产规则检查', () => {
  for (const source of [
    "import type { TestContext } from 'vitest'",
    "import type {\n  TestContext,\n} from 'vitest'",
    "import { type TestContext, type Mock } from 'vitest'",
  ]) {
    assert.ok(!isTestFile('apps/web/src/node/runtime.ts', source), source)
    assert.ok(!isTestFile('apps/jobs/src/smtp.node.ts', source), source)
  }
  // 路径不在 src/node、也不是 .node.ts：即使做值导入也不按测试文件放行
  assert.ok(!isTestFile('apps/jobs/src/cron/workspace-cleanup.ts', "import { vi } from 'vitest'"))
  assert.ok(!isTestFile('packages/billing/src/cron.ts', "import { expect } from 'vitest'"))
  // 反向规则仍然生效：生产文件只导入 vitest 类型、却传了只供测试的范围选项
  const root = mkdtempSync(join(tmpdir(), 'cleanup-scope-'))
  try {
    const cron = join(root, 'apps/jobs/src/cron')
    mkdirSync(cron, { recursive: true })
    writeFileSync(
      join(cron, 'hold-sweep.ts'),
      [
        "import type { Mock } from 'vitest'",
        'export const run = (db) => runHoldSweep(db, undefined, { workspaceIds: [] })',
      ].join('\n'),
    )
    const node = join(root, 'apps/web/src/node')
    mkdirSync(node, { recursive: true })
    writeFileSync(
      join(node, 'cleanup.node.ts'),
      [
        "import { it } from 'vitest'",
        "it('cleans', () => purgeDeletedUserAiContent(db, { userIds: [id] }))",
      ].join('\n'),
    )
    assert.deepEqual(
      checkCleanupScope(root).map((p) => `${p.file}:${p.name}:${p.reason}`),
      ['apps/jobs/src/cron/hold-sweep.ts:runHoldSweep:production-scope'],
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('purgeDeletedUserAiContent、runHoldSweep 与 purgeDeletedPersonalWorkspaceShareCards 按各自的范围选项检查', () => {
  const named = (problems) => problems.map((p) => `${p.name}:${p.reason}:${p.line}`)
  assert.deepEqual(
    named(
      findScopeProblems(
        [
          'await purgeDeletedUserAiContent(db, { batchSize: 1 })',
          'await purgeDeletedUserAiContent(db, { batchSize: 1, userIds: [member.id] })',
          'await purgeDeletedUserAiContent(db, { workspaceIds: [ws] })',
          'await runHoldSweep(db)',
          'await runHoldSweep(db, now, { cap: 2, workspaceIds })',
          'await runHoldSweep(db, now, { workspaceIds: undefined })',
          '// cleanup-scope: unscoped-ok 上限为 0',
          'await runHoldSweep(db, now, { cap: 0 })',
          'await purgeDeletedPersonalWorkspaceShareCards(db, cleanup)',
          'await purgeDeletedPersonalWorkspaceShareCards(db, cleanup, target.id)',
          'await purgeDeletedPersonalWorkspaceShareCards(db, cleanup, undefined, { workspaceIds })',
          'const sweep = runHoldSweep',
        ].join('\n'),
      ),
    ),
    [
      'purgeDeletedUserAiContent:unscoped:1',
      'purgeDeletedUserAiContent:unscoped:3',
      'runHoldSweep:reference:12',
      'runHoldSweep:unscoped:4',
      'runHoldSweep:undefined-scope:6',
      'purgeDeletedPersonalWorkspaceShareCards:unscoped:9',
      'purgeDeletedPersonalWorkspaceShareCards:unscoped:10',
    ],
  )
  assert.deepEqual(
    inProduction(
      'const { guard, ...deletedUsers } = await purgeDeletedUserAiContent(db)',
      'await purgeDeletedUserAiContent(db, { userIds })',
      'run: (c) => runHoldSweep(c.db, c.now),',
      'run: (c) => runHoldSweep(c.db, c.now, { workspaceIds: [id] }),',
      'await purgeDeletedPersonalWorkspaceShareCards(options.db, cleanup, fresh.user.id, { maxIndexes: 20 })',
      'await purgeDeletedPersonalWorkspaceShareCards(db, cleanup, undefined, { workspaceIds })',
    ),
    ['production-scope:2', 'production-scope:4', 'production-scope:6'],
  )
})

test('billing 的 runCreditExpiration、runSubscriptionReconciliation 与 clearResolvedRefundContacts 按 workspaceIds 检查', () => {
  const named = (problems) => problems.map((p) => `${p.name}:${p.reason}:${p.line}`)
  assert.deepEqual(
    named(
      findScopeProblems(
        [
          'await runCreditExpiration(db, now, { cap: 1 })',
          'await runCreditExpiration(db, now, { cap: 1, workspaceIds: [ws] })',
          'await runSubscriptionReconciliation(db, { paypal: provider }, { now: () => now })',
          'await runSubscriptionReconciliation(db, { paypal: provider }, { now: () => now, workspaceIds: [ws] })',
          'await clearResolvedRefundContacts(db, now)',
          'await clearResolvedRefundContacts(db, now, { workspaceIds: undefined })',
          '// cleanup-scope: unscoped-ok 只作用于回滚的事务内的空临时表',
          'await clearResolvedRefundContacts(db, now, { cap: 0 })',
          'const expire = runCreditExpiration',
        ].join('\n'),
      ),
    ),
    [
      'runCreditExpiration:reference:9',
      'runCreditExpiration:unscoped:1',
      'runSubscriptionReconciliation:unscoped:3',
      'clearResolvedRefundContacts:unscoped:5',
      'clearResolvedRefundContacts:undefined-scope:6',
    ],
  )
  // apps/jobs 的生产 cron 不传；传入即报错
  assert.deepEqual(
    inProduction(
      'run: (c) => runCreditExpiration(c.db, c.now),',
      'run: (c) => runCreditExpiration(c.db, c.now, { workspaceIds: [id] }),',
      'runSubscriptionReconciliation(payments(c).db, payments(c).providers, { alert: c.alert, now: () => c.now })',
      'runSubscriptionReconciliation(db, providers, { now: () => c.now, workspaceIds })',
      'run: (c) => clearResolvedRefundContacts(payments(c).db, c.now),',
      'run: (c) => clearResolvedRefundContacts(payments(c).db, c.now, { workspaceIds: [] }),',
    ),
    ['production-scope:2', 'production-scope:4', 'production-scope:6'],
  )
})

test('billing 的 cleanupSignupBonusIpClaims 按 userIds 检查', () => {
  assert.deepEqual(
    findScopeProblems(
      [
        'await cleanupSignupBonusIpClaims(db, now)',
        'await cleanupSignupBonusIpClaims(db, now, { userIds: [id] })',
      ].join('\n'),
    ).map((p) => `${p.reason}:${p.line}`),
    ['unscoped:1'],
  )
  assert.deepEqual(
    inProduction(
      'run: (c) => cleanupSignupBonusIpClaims(c.db, c.now),',
      'run: (c) => cleanupSignupBonusIpClaims(c.db, c.now, { userIds: [] }),',
    ),
    ['production-scope:2'],
  )
})

test('billing 的 runPendingCompensations、runAnnualGrants 与 runCreditReconciliation 按 workspaceIds 检查', () => {
  const named = (problems) => problems.map((p) => `${p.name}:${p.reason}:${p.line}`)
  assert.deepEqual(
    named(
      findScopeProblems(
        [
          'await runPendingCompensations({ db, providers: { stripe: provider } })',
          'await runPendingCompensations({ db, providers: { stripe: provider }, workspaceIds: [ws] })',
          'await runAnnualGrants(db, now)',
          'await runAnnualGrants(db, now, { workspaceIds: [ws] })',
          'await runCreditReconciliation(db, { alert })',
          'await runCreditReconciliation(db, { alert, workspaceIds: undefined })',
          '// cleanup-scope: unscoped-ok 只作用于会话内的空临时表',
          'await runCreditReconciliation(db)',
          'const compensate = runPendingCompensations',
        ].join('\n'),
      ),
    ),
    [
      'runPendingCompensations:reference:9',
      'runPendingCompensations:unscoped:1',
      'runAnnualGrants:unscoped:3',
      'runCreditReconciliation:unscoped:5',
      'runCreditReconciliation:undefined-scope:6',
    ],
  )
  // apps/jobs 的生产 cron 不传；传入即报错
  assert.deepEqual(
    inProduction(
      "['compensation', () => runPendingCompensations(context)],",
      "['compensation', () => runPendingCompensations({ ...context, workspaceIds })],",
      'runAnnualGrants(payments(c).db, c.now, { alert: c.alert })',
      'runAnnualGrants(payments(c).db, c.now, { alert: c.alert, workspaceIds: [id] })',
      'run: (c) => runCreditReconciliation(c.db, { alert: c.alert }),',
      'run: (c) => runCreditReconciliation(c.db, { alert: c.alert, workspaceIds: [] }),',
    ),
    ['production-scope:2', 'production-scope:4', 'production-scope:6'],
  )
})

test('仓库当前两个方向都没有问题', () => {
  assert.deepEqual(checkCleanupScope(), [])
})

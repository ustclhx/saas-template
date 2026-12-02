import assert from 'node:assert/strict'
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

test('仓库当前两个方向都没有问题', () => {
  assert.deepEqual(checkCleanupScope(), [])
})

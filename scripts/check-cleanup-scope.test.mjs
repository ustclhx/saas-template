import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkCleanupScope, findUnscopedCalls, isTestFile } from './check-cleanup-scope.mjs'

const lines = (text) => findUnscopedCalls(text).map((p) => `${p.reason}:${p.line}`)

test('不限范围的测试调用被拦下，带范围或注明豁免的放行', () => {
  assert.deepEqual(
    lines(
      [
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
      ].join('\n'),
    ),
    ['unscoped:1', 'unscoped:2', 'unscoped:10'],
  )
})

test('mock、断言与函数定义不算调用；字符串里的括号不影响参数范围', () => {
  assert.deepEqual(
    lines(
      [
        'vi.mocked(cleanupExpiredWorkspaces).mockRejectedValue(new Error("x"))',
        'expect(cleanupExpiredWorkspaces).toHaveBeenCalled()',
        'export async function cleanupExpiredWorkspaces(db, opts) {}',
        "await cleanupExpiredWorkspaces(db, { label: ')', workspaceIds: [id] })",
      ].join('\n'),
    ),
    [],
  )
})

test('改名导入会绕过检查，直接拒绝', () => {
  assert.deepEqual(lines("import { cleanupExpiredWorkspaces as purge } from '@saas/auth'"), [
    'alias:0',
  ])
})

test('只扫描测试文件', () => {
  assert.ok(isTestFile('packages/auth/test/ai-content-cleanup.test.ts'))
  assert.ok(isTestFile('apps/web/e2e/fixtures.ts'))
  assert.ok(isTestFile('packages/auth/probe/cleanup.probe.ts'))
  assert.ok(!isTestFile('apps/jobs/src/cron/workspace-cleanup.ts'))
})

test('仓库当前没有未限定范围的测试调用', () => {
  assert.deepEqual(checkCleanupScope(), [])
})

import assert from 'node:assert/strict'
import test from 'node:test'
import { unmatchedTestFiles } from './check-test-files.mjs'

const REPO = {
  'package.json': `{"scripts":{"check":"node --test scripts/a.test.mjs 'scripts/growth/**/*.test.mjs'"}}`,
  '.github/workflows/ci.yml': 'run: node --test scripts/ci-only.test.mjs',
  'packages/plain/package.json': '{"scripts":{"test":"vitest run"}}',
  'plugins/demo/package.json': '{"scripts":{"test":"vitest run"}}',
  'plugins/demo/vitest.config.ts': `import { defineConfig } from 'vitest/config'
// include: ['src/**/*.test.ts']
export default defineConfig({ test: { projects: [
  { test: { include: ['test/**/*.test.ts'], exclude: ['test/**/*.integration.test.ts'] } },
  ...(process.env.DB ? [{ test: { include: ['test/**/*.integration.test.ts'] } }] : []),
] } })`,
  'apps/web/package.json': '{"scripts":{"test":"vitest run"}}',
  'apps/web/vitest.config.ts': `import { defineConfig } from 'vitest/config'
const pluginUnitTests = dirs.map((pluginDir) => \`\${pluginDir}/src/{web,node}/**/*.test.{ts,tsx}\`)
export default defineConfig({ test: { include: ['src/**/*.test.{ts,tsx}', ...pluginUnitTests] } })`,
  'apps/web/test/node/server.config.ts': `import { defineConfig } from 'vitest/config'
export default defineConfig({ test: { include: ['test/node/server.node.ts'] } })`,
  'apps/web/playwright.config.ts': `export default { testIgnore: ['**/agents/**', /selfhost\\.spec\\.ts/] }`,
  'apps/web/playwright.agents.config.ts': `export default { testMatch: 'agents/**/*.spec.ts' }`,
}
const check = (extra) => {
  const files = { ...REPO, ...extra }
  return unmatchedTestFiles(Object.keys(files), (path) => files[path])
}

test('有配置运行的测试文件都不报', () => {
  assert.deepEqual(
    check({
      'packages/plain/src/x.test.ts': '',
      'plugins/demo/test/x.test.ts': '',
      // 按环境条件加入的 include 也算
      'plugins/demo/test/db.integration.test.ts': '',
      'plugins/demo/src/web/ui.test.tsx': '',
      'apps/web/src/a.test.tsx': '',
      'apps/web/test/node/server.node.ts': `import { it } from 'vitest'`,
      'apps/web/e2e/home.spec.ts': '',
      'apps/web/e2e/agents/chat.spec.ts': '',
      'scripts/a.test.mjs': '',
      'scripts/growth/deep/b.test.mjs': '',
      'scripts/ci-only.test.mjs': '',
      // 同后缀的入口源码不是测试
      'apps/web/src/server.node.ts': `import { serve } from 'srvx'`,
    }),
    [],
  )
})

test('没有任何配置运行的测试文件逐个报出', () => {
  const orphans = {
    // 只在注释里写过的 include 不算；Worker 侧测试就是这样漏掉的
    'plugins/demo/src/worker/approval.test.ts': '',
    'apps/web/test/node/other.node.ts': `import { it } from 'vitest'`,
    'apps/web/e2e/selfhost.spec.ts': '',
    'scripts/forgotten.test.mjs': '',
  }
  assert.deepEqual(check(orphans), Object.keys(orphans))
})

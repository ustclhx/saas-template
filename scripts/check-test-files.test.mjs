import assert from 'node:assert/strict'
import test from 'node:test'
import { nodeTestFiles, unmatchedTestFiles } from './check-test-files.mjs'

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
  'apps/web/playwright.config.ts': String.raw`import { defineConfig, devices } from '@playwright/test'
const url = 'http://localhost' // testDir: './src'
export default defineConfig({
  testDir: './e2e',
  testIgnore: ['**/agents/**', /\/e2e\/smoke\.spec\.ts$/, ...(!staging ? ['**/staging/**'] : [])],
  use: { testMatch: 'nested.spec.ts', ...(ci && { trace: 'off' }) },
  projects: staging
    ? [{ name: 'staging', testDir: './e2e/staging', use: { ...devices['Desktop Chrome'] } }]
    : [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  ...(!staging && { webServer: [] }),
})`,
  'apps/web/playwright.agents.config.ts': String.raw`import { defineConfig } from '@playwright/test'
import base from './playwright.config.ts'
export default defineConfig({ ...base, testMatch: /agents\/.+\.spec\.ts$/, testIgnore: [] })`,
  'apps/web/playwright.selfhost.config.ts': `import { defineConfig } from '@playwright/test'
export default defineConfig({ testDir: './e2e/selfhost', testMatch: '**/*.selfhost.ts' })`,
  'apps/web/playwright.live.config.ts': `import { defineConfig } from '@playwright/test'
export default defineConfig({ testDir: './e2e-live', testMatch: '**/*.spec.ts' })`,
  'apps/web/acceptance/playwright.config.ts': `import { defineConfig } from '@playwright/test'
const projects = [{ name: 'acceptance', testMatch: 'acceptance.spec.ts' }]
export default defineConfig({ testDir: '.', projects: projects })`,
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
      'apps/web/e2e/staging/smoke.spec.ts': '',
      'apps/web/e2e/selfhost/auth.selfhost.ts': '',
      'apps/web/e2e-live/pay.spec.ts': '',
      // 被收集的文件逐层带入的也算运行
      'apps/web/acceptance/acceptance.spec.ts': `import './chat.spec.ts'`,
      'apps/web/acceptance/chat.spec.ts': `import './media.spec.ts'`,
      'apps/web/acceptance/media.spec.ts': '',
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
    // 目录与文件模式要在同一份配置里都对得上
    'apps/web/e2e/account.selfhost.ts': '',
    'apps/web/src/forgotten.spec.ts': '',
    'apps/web/e2e/smoke.spec.ts': '',
    'apps/web/e2e-live/pay.selfhost.ts': '',
    'apps/web/acceptance/lonely.spec.ts': '',
    // 只在注释里提到，不算带入
    'apps/web/acceptance/noted.spec.ts': `// import './lonely.spec.ts'`,
    'scripts/forgotten.test.mjs': '',
  }
  assert.deepEqual(check(orphans), Object.keys(orphans))
})

test('Playwright 配置里读不懂的写法按没有运行算', () => {
  const file = 'apps/web/odd/a.spec.ts'
  const orphan = (body, head = '') =>
    check({
      [file]: '',
      'apps/web/odd/odd.config.ts': `import { defineConfig } from '@playwright/test'\n${head}\nexport default defineConfig({ ${body} })`,
    })
  assert.deepEqual(orphan(`testDir: '.'`), [])
  assert.deepEqual(orphan(`testDir: '.', testIgnore: ['b.spec.ts']`), [])
  for (const [body, head] of [
    [`testDir: dir`],
    ['testDir: `${root}/odd`'],
    [`testDir`],
    [`testDir: '.', testIgnore: ignored`],
    [`testDir: '.', testIgnore: [...ignored, 'b.spec.ts']`],
    [`testDir: '.', testMatch: matcher()`],
    [`testDir: '.', projects: makeProjects()`],
    [`testDir: '.', projects: [{ ...shared, name: 'x' }]`],
    [`...shared, testDir: '.'`, `import shared from 'somewhere'`],
    [`testDir: '.', ...(ci && { testMatch: 'b.spec.ts' })`],
    // 沿用总目录时，按条件排除的也算排除
    [`testDir: '.', testIgnore: [...(ci ? ['a.spec.ts'] : [])]`],
  ])
    assert.deepEqual(orphan(body, head), [file], body)
})

test('只有 node --test 的文件参数算运行', () => {
  for (const [command, files] of [
    ['node --test a.test.mjs b.test.mjs', ['a.test.mjs', 'b.test.mjs']],
    [`CI=1 node --test --test-reporter=dot 'x/**/*.test.mjs'`, ['x/**/*.test.mjs']],
    ['node build.mjs && node --test a.test.mjs', ['a.test.mjs']],
    ['node --check a.test.mjs', []],
    ['node --test --check a.test.mjs', []],
    ['node a.test.mjs', []],
    ['node a.test.mjs --test', []],
    ['node runner.mjs --test a.test.mjs', []],
    ['echo node --test a.test.mjs', []],
    ['node --test a.test.mjs && node --check b.test.mjs', ['a.test.mjs']],
    ['biome check b.test.mjs', []],
    ['cd sub && node --test a.test.mjs', []],
  ])
    assert.deepEqual(nodeTestFiles(command), files, command)
})

test('package.json 与工作流里只检查语法或注释掉的测试照样报出', () => {
  assert.deepEqual(
    check({
      'packages/tool/package.json': '{"scripts":{"check":"node --check scripts/x.test.mjs"}}',
      'packages/tool/scripts/x.test.mjs': '',
      '.github/workflows/more.yml': `steps:
  # - run: node --test scripts/off.test.mjs
  - name: node --test scripts/named.test.mjs
  - run: |
      node --test scripts/one.test.mjs \\
        scripts/two.test.mjs`,
      'scripts/off.test.mjs': '',
      'scripts/named.test.mjs': '',
      'scripts/one.test.mjs': '',
      'scripts/two.test.mjs': '',
    }),
    ['packages/tool/scripts/x.test.mjs', 'scripts/off.test.mjs', 'scripts/named.test.mjs'],
  )
})

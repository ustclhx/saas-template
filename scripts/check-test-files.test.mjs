import assert from 'node:assert/strict'
import test from 'node:test'
import { checkTestFiles, nodeTestFiles } from './check-test-files.mjs'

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
  testIgnore: ['**/agents/**', /\/e2e\/smoke\.spec\.ts$/, '**/staging/**'],
  use: { testMatch: 'nested.spec.ts', ...(ci && { trace: 'off' }) },
  projects: staging
    ? [{ name: 'staging', testDir: './e2e/staging', testIgnore: [], use: { ...devices['Desktop Chrome'] } }]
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
const results = (extra) => {
  const files = { ...REPO, ...extra }
  return checkTestFiles(Object.keys(files), (path) => files[path])
}
/** 只有确定没人运行的；用例里的配置都读得懂 */
const check = (extra) => {
  const { missing, unclear } = results(extra)
  assert.deepEqual(unclear, [])
  return missing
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

const PLAYWRIGHT = `import { defineConfig } from '@playwright/test'\n`
const ODD = 'apps/web/odd/odd.config.ts'
/** apps/web/odd 里几个测试文件只靠 odd.config.ts 收集时的结论 */
const odd = (tests, body, head = '', extra = {}) =>
  results({
    ...Object.fromEntries(tests.map((name) => [`apps/web/odd/${name}`, ''])),
    [ODD]: `${PLAYWRIGHT}${head}\nexport default defineConfig({ ${body} })`,
    ...extra,
  })
const files = (names) => names.map((name) => `apps/web/odd/${name}`)

test('Playwright 配置里读不懂的写法报成判断不了，并指出是哪一处', () => {
  for (const [body, what, head] of [
    [`testDir: dir`, 'testDir'],
    ['testDir: `${root}/odd`', 'testDir'],
    [`testDir`, 'testDir'],
    [`testDir: '.', testIgnore: ignored`, 'testIgnore'],
    [`testDir: '.', testIgnore: [...ignored, 'b.spec.ts']`, 'testIgnore'],
    [`testDir: '.', testMatch: matcher()`, 'testMatch'],
    ['testDir: ".", testMatch: `${area}/*.spec.ts`', 'testMatch'],
    [`testDir: '.', projects: makeProjects()`, 'projects 里的 makeProjects()'],
    [`testDir: '.', projects`, 'projects 里的 projects'],
    [
      `testDir: '.', projects: [{ ...shared, name: 'x' }]`,
      `projects 里的 { ...shared, name: 'x' }`,
    ],
    [
      `testDir: '.', projects: LIST.map((p) => { return { ...p } })`,
      'projects 里的 LIST.map((p) => { return { ...p } })',
      `const LIST = [{ name: 'x' }]`,
    ],
    [
      `testDir: '.', projects: load().map((p) => ({ ...p }))`,
      'projects 里的 load().map((p) => ({ ...p }))',
    ],
    [`...shared, testDir: '.'`, '展开 ...shared', `import { shared } from 'somewhere'`],
    [
      `testDir: '.', ...(ci && { testMatch: 'b.spec.ts' })`,
      `展开 ...(ci && { testMatch: 'b.spec.ts' })`,
    ],
    [`testDir: '.', ...(ci && overrides)`, '展开 ...(ci && overrides)'],
    [`testDir: '.', testMatch: ['a', 'b'].map((n) => n + '.spec.ts')`, 'testMatch'],
    [`testDir: '.', testMatch: 'a' + suffix`, 'testMatch'],
    // 带引号的键、方法与取值函数同样可能盖住前面的键
    [`testDir: '.', 'testIgnore': '**/*.spec.ts'`, `'testIgnore': '**/*.spec.ts'`],
    [`testDir: '.', get testIgnore() { return '**' }`, `get testIgnore() { return '**' }`],
    [`testDir: '.', projects: [{ ['testDir']: './x' }]`, `projects 里的 { ['testDir']: './x' }`],
    [
      `testDir: '.', projects: LIST`,
      'projects 里的 LIST',
      `const LIST = [{ name: 'x' }]\nLIST.length = 0`,
    ],
    [
      `testDir: '.', projects: LIST.map((p) => ({ ...p })).slice(1)`,
      'projects 里的 LIST.map((p) => ({ ...p })).slice(1)',
      `const LIST = [{ name: 'x' }]`,
    ],
    [
      `testDir: '.', projects: LIST.map((p) => ({ testMatch: 'a.spec.ts', ...p }))`,
      `projects 里的 LIST.map((p) => ({ testMatch: 'a.spec.ts', ...p }))`,
      `const LIST = [{ testMatch: 'b.spec.ts' }]`,
    ],
  ])
    assert.deepEqual(
      odd(['a.spec.ts'], body, head),
      { missing: [], unclear: [{ file: 'apps/web/odd/a.spec.ts', config: ODD, what }] },
      body,
    )
})

test('读不懂的配置管不到的测试仍算没有运行', () => {
  const missing = (body) =>
    assert.deepEqual(odd(['a.spec.ts'], body), { missing: files(['a.spec.ts']), unclear: [] }, body)
  // 目录、排除已经写明对不上
  missing(`testDir: './other', testMatch: matcher()`)
  missing(`testDir: '.', testMatch: 'b.spec.ts', testIgnore: ignored`)
  missing(`testDir: '.', testMatch: matcher(), testIgnore: 'a.spec.ts'`)
  // 别的包里的配置读不懂，与这里无关
  assert.deepEqual(
    results({
      'packages/plain/x.config.ts': `${PLAYWRIGHT}export default defineConfig({ projects: make() })`,
      'plugins/demo/lonely.spec.ts': '',
    }).missing,
    ['plugins/demo/lonely.spec.ts'],
  )
})

test('Playwright 实际一个用例都不收集的写法，不当成已经运行', () => {
  // 每一种都用真实的 `playwright test --list` 对照过：收集数为 0
  const base = {
    'apps/web/shared/empty.ts': `${PLAYWRIGHT}export default defineConfig({ testDir: './empty' })`,
  }
  for (const [body, what, head, extra] of [
    [
      `projects: lanes.map((name) => ({ name, testDir: '.' }))`,
      null, // 空列表读得懂：确定没有 project
      `const lanes = []`,
    ],
    [
      `projects: lanes`,
      'projects 里的 lanes',
      `const lanes = [{ testDir: '.' }].filter(() => false)`,
    ],
    [`testDir: '.', ...base`, '展开 ...base', `import base from '../shared/empty.ts'`, base],
    [`testDir: '.', ['testIgnore']: '**/*.spec.ts'`, `['testIgnore']: '**/*.spec.ts'`],
    [
      `testDir: '.', testIgnore: [...(true ? ['**/*.spec.ts'] : [])], projects: [{ testDir: '.' }]`,
      'testIgnore',
    ],
    [
      `testDir: '.', projects: [...(false ? [{ testDir: '.' }] : [])]`,
      `projects 里的 ...(false ? [{ testDir: '.' }] : [])`,
    ],
    [
      `testDir: '.', ...(true ? { testIgnore: '**/*.spec.ts' } : false && { retries: 0 })`,
      `展开 ...(true ? { testIgnore: '**/*.spec.ts' } : false && { retries: 0 })`,
    ],
    [
      `testDir: '.', ...(shared || (false && { retries: 0 }))`,
      '展开 ...(shared || (false && { retries: 0 }))',
      `const shared = { testIgnore: '**/*.spec.ts' }`,
    ],
    [
      `testDir: '.', ...(shared || false && { retries: 0 })`,
      '展开 ...(shared || false && { retries: 0 })',
      `const shared = { testIgnore: '**/*.spec.ts' }`,
    ],
    [String.raw`testDir: '.', testIgnore: '**/*.\x73pec.ts'`, 'testIgnore'],
    [String.raw`testDir: '.', testIgnore: ['**/*.\x73pec.ts']`, 'testIgnore'],
    [
      String.raw`testDir: '.', 'test\x49gnore': '**/*.spec.ts'`,
      String.raw`'test\x49gnore': '**/*.spec.ts'`,
    ],
    [
      String.raw`testDir: '.', test\u0049gnore: '**/*.spec.ts'`,
      String.raw`test\u0049gnore: '**/*.spec.ts'`,
    ],
  ])
    assert.deepEqual(
      odd(['a.spec.ts'], body, head, extra),
      what === null
        ? { missing: files(['a.spec.ts']), unclear: [] }
        : { missing: [], unclear: [{ file: 'apps/web/odd/a.spec.ts', config: ODD, what }] },
      body,
    )
  // defineConfig 的第二个对象盖过第一个
  assert.equal(
    results({
      'apps/web/odd/a.spec.ts': '',
      [ODD]: `${PLAYWRIGHT}export default defineConfig({ testDir: '.' }, { testIgnore: '**' })`,
    }).unclear[0].what,
    'export default',
  )
})

test('projects 由 .map 生成或沿用另一份配置时照样读懂', () => {
  const all = ['a.spec.ts', 'b.spec.ts', 'sub/c.spec.ts']
  // [配置, 会收集的文件, 配置前面的代码, 其他文件]
  for (const [body, collected, head, extra] of [
    [
      `testDir: '.', projects: LIST.map((p) => ({ ...p, use: { ...devices.x } }))`,
      ['a.spec.ts', 'sub/c.spec.ts'],
      `const LIST = [{ name: 'a', testMatch: 'a.spec.ts' }, { name: 'c', testDir: './sub' }] as const`,
    ],
    // 回调里写的键盖过元素里的
    [
      `testDir: '.', projects: LIST.map((p) => ({ ...p, testMatch: /b\\.spec\\.ts$/ }))`,
      ['b.spec.ts'],
      `const LIST: Project[] = [{ name: 'a', testMatch: 'a.spec.ts' }]`,
    ],
    [`testDir: '.', projects: ['x'].map((name) => ({ name, use: { ...devices[name] } }))`, all],
    [
      `testDir: '.', projects: [...LIST, { testMatch: 'b.spec.ts' }]`,
      ['a.spec.ts', 'b.spec.ts'],
      `const LIST = [{ testMatch: 'a.spec.ts' }]`,
    ],
    [
      `testDir: '.', projects: x ? y ? [{ testMatch: 'a.spec.ts' }] : [] : [{ testMatch: 'b.spec.ts' }]`,
      ['a.spec.ts', 'b.spec.ts'],
    ],
  ])
    assert.deepEqual(
      odd(all, body, head, extra),
      { missing: files(all.filter((name) => !collected.includes(name))), unclear: [] },
      body,
    )

  // base 只用来取 projects：总目录、总匹配不跟着来，目录按最终这份配置的位置解析
  const base = {
    'apps/web/shared/base.ts': `${PLAYWRIGHT}
const smoke = [{ name: 'smoke', testMatch: 'b.spec.ts' }]
export default defineConfig({ testDir: './nowhere', projects: [{ testDir: './sub' }, ...smoke] })`,
  }
  for (const [body, collected, head] of [
    [
      `projects: base.projects`,
      ['b.spec.ts', 'sub/c.spec.ts'],
      `import base from '../shared/base.ts'`,
    ],
    [
      `projects: (base.projects ?? []).map((p) => ({ ...p, use: {} }))`,
      ['b.spec.ts', 'sub/c.spec.ts'],
      `const { default: base } = await import('../shared/base.ts')`,
    ],
    [
      `projects: base.projects?.map((p) => ({ ...p, testMatch: 'a.spec.ts', testDir: '.' }))`,
      ['a.spec.ts'],
      `import base from '../shared/base.ts'`,
    ],
  ])
    assert.deepEqual(
      odd(all, body, head, base),
      { missing: files(all.filter((name) => !collected.includes(name))), unclear: [] },
      body,
    )
  // 沿用的那份自己读不懂时，说的是当前配置里的这一处
  assert.deepEqual(
    odd(['a.spec.ts'], `projects: base.projects`, `import base from '../shared/base.ts'`, {
      'apps/web/shared/base.ts': `export default { projects: make() }`,
    }).unclear,
    [{ file: 'apps/web/odd/a.spec.ts', config: ODD, what: 'projects 里的 base.projects' }],
  )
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

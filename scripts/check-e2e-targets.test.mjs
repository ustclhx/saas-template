import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { e2eTargetProblems, loadConfig, playwrightConfigs } from './check-e2e-targets.mjs'

const refused = async (_file, env) =>
  `Error: Demo must not run; unset ${Object.keys(env)} and retry`
const problems = (files, load = refused) =>
  e2eTargetProblems(Object.keys(files), (file) => files[file], load)

test('apps/web 下的 *.config.ts 都要归类，不看内容怎么写；只放过列出的 vite 与 vitest 配置', async () => {
  const configs = [
    // 不写扩展名地沿用另一份配置，或导出带类型的普通对象，Playwright 同样接受
    ['apps/web/e2e/odd/smoke.config.ts', `export { default } from '../../playwright.config'`],
    ['apps/web/e2e/odd/typed.config.ts', `export default {} satisfies PlaywrightTestConfig`],
    ['apps/web/playwright.config.ts', ''],
  ]
  const others = [
    'apps/web/vite.config.ts',
    'apps/web/vite.node.config.ts',
    'apps/web/vitest.ai-node.config.ts',
    'apps/web/test/node/vitest.config.ts',
    'apps/web/src/server/template-config.ts',
    'packages/db/drizzle.config.ts',
  ]
  const files = Object.fromEntries([...others.map((file) => [file, '']), ...configs])
  assert.deepEqual(
    playwrightConfigs(Object.keys(files)),
    configs.map(([file]) => file),
  )
  const found = await problems(files)
  assert.equal(found.length, 3)
  for (const problem of found) assert.match(problem, /没有写明能连哪里/)
})

test('没归类、写错类别或写了两行的配置都报出，并给出三种写法', async () => {
  const found = await problems({
    'apps/web/playwright.none.config.ts': '',
    'apps/web/playwright.typo.config.ts': `// e2e-target: locale-only\n`,
    'apps/web/playwright.twice.config.ts': `// e2e-target: remote\n// e2e-target: local-only\n`,
    'apps/web/playwright.ok.config.ts': `// e2e-target: remote\n`,
  })
  assert.equal(found.length, 3)
  assert.match(found[0], /none\.config\.ts：没有写明能连哪里.*local-only.*staging-only.*remote/)
  assert.match(found.join('\n'), /typo\.config\.ts：e2e-target 只能写一行/)
  assert.match(found.join('\n'), /twice\.config\.ts：e2e-target 只能写一行/)
})

test('只限本机的带两个变量各试一次；能连预发的还要试把正式站填进 STAGING_URL', async () => {
  const tried = []
  const files = {
    'apps/web/playwright.local.config.ts': '// e2e-target: local-only\n',
    'apps/web/playwright.remote.config.ts': '// e2e-target: remote\n',
    'apps/web/playwright.staging.config.ts': '// e2e-target: staging-only\n',
  }
  const load = (file, env) => {
    tried.push([file.split('.')[1], ...Object.entries(env).flat()].join(' '))
    return refused(file, env)
  }
  assert.deepEqual(await problems(files, load), [])
  assert.deepEqual(tried.sort(), [
    'local PRODUCTION_URL https://example.invalid',
    'local STAGING_URL https://example.invalid',
    'remote STAGING_URL https://production.invalid',
    'staging PRODUCTION_URL https://example.invalid',
    'staging STAGING_URL https://production.invalid',
  ])
})

test('真实加载：漏掉一个变量会报出；因别的原因加载失败不算拒绝', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'saas-e2e-targets-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const refuse = (names) =>
    `for (const name of ${JSON.stringify(names)}) if (process.env[name]) throw new Error(\`Demo must not run; unset \${name} and retry\`)\n`
  const files = {
    'apps/web/playwright.both.config.ts': refuse(['STAGING_URL', 'PRODUCTION_URL']),
    'apps/web/playwright.leaky.config.ts': refuse(['STAGING_URL']),
    'apps/web/playwright.broken.config.ts': `import './missing.ts'\n`,
  }
  for (const [file, body] of Object.entries(files)) {
    files[file] = `// e2e-target: local-only\n${body}export default {}\n`
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), files[file])
  }
  const found = await problems(files, (file, env) => loadConfig(root, file, env))
  assert.equal(found.length, 3)
  for (const problem of found.slice(0, 2)) assert.match(problem, /broken\.config\.ts：.*报了别的错/)
  assert.match(found[2], /leaky\.config\.ts：标为 local-only，PRODUCTION_URL 设成 \S+ 却照常加载/)
})

const guard = new URL('../apps/web/e2e/refuse-production.ts', import.meta.url).href

test('正式环境域名从 routes 与 APP_URL 读出，两份配置各写一半也认得', async () => {
  const { productionHosts } = await import(guard)
  assert.deepEqual(
    productionHosts([
      `{ // 注释
        "vars": { "APP_URL": "http://localhost:3000" },
        "env": {
          "staging": { "vars": { "APP_URL": "https://staging.acme.test" } },
          "production": { "vars": { "APP_URL": "https://App.acme.test:443/" } },
        } }`,
      `{ "env": { "production": { "routes": [
        { "pattern": "www.acme.test", "custom_domain": true }, "shop.test/*"
      ] } } }`,
      '{}',
    ]),
    ['app.acme.test', 'acme.test', 'shop.test'],
  )
})

test('正式域名只写在前置配置里，也拒绝填进 STAGING_URL', async () => {
  const root = mkdtempSync(join(tmpdir(), 'e2e-front-domain-'))
  try {
    const copy = (path) => {
      mkdirSync(dirname(join(root, path)), { recursive: true })
      cpSync(new URL(`../${path}`, import.meta.url), join(root, path), { recursive: true })
    }
    for (const path of [
      'apps/web/e2e/refuse-production.ts',
      'scripts/production',
      'scripts/deploy',
      'scripts/lib',
    ])
      copy(path)
    writeFileSync(join(root, 'package.json'), '{ "type": "module" }')
    writeFileSync(join(root, 'apps/web/wrangler.jsonc'), '{ "env": { "production": {} } }')
    writeFileSync(
      join(root, 'apps/web/wrangler.front.jsonc'),
      `{ "env": {
        "staging": { "routes": [{ "pattern": "staging.acme.test", "custom_domain": true }] },
        "production": { "routes": [{ "pattern": "acme.test", "custom_domain": true }] }
      } }`,
    )
    const file = 'apps/web/demo.config.ts'
    writeFileSync(
      join(root, file),
      "import { refuseProductionAsStaging } from './e2e/refuse-production.ts'\nrefuseProductionAsStaging('Demo')\n",
    )
    assert.match(
      (await loadConfig(root, file, { STAGING_URL: 'https://www.acme.test' })) ?? '',
      /points to production; unset STAGING_URL/,
    )
    assert.equal(await loadConfig(root, file, { STAGING_URL: 'https://staging.acme.test' }), null)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('STAGING_URL 是正式站或两个变量同时设置时拒绝，写法不同也认得', async (t) => {
  const { refuseProductionAsStaging } = await import(guard)
  const before = { ...process.env }
  t.after(() => {
    process.env = before
  })
  const refuses = (STAGING_URL, PRODUCTION_URL = '') => {
    Object.assign(process.env, { STAGING_URL, PRODUCTION_URL })
    try {
      refuseProductionAsStaging('Demo')
      return ''
    } catch (error) {
      return error.message
    }
  }
  assert.equal(refuses(''), '')
  assert.equal(refuses('', 'https://production.invalid'), '')
  assert.equal(refuses('https://example.invalid'), '')
  assert.equal(refuses('http://localhost:3000'), '')
  for (const address of [
    'https://production.invalid',
    'http://PRODUCTION.invalid:8080/en?x=1',
    'https://production.invalid./',
    'https://www.production.invalid/',
    'production.invalid',
  ])
    assert.match(refuses(address), /points to production; unset STAGING_URL/, address)
  assert.match(
    refuses('https://example.invalid', 'https://example.invalid'),
    /unset STAGING_URL or PRODUCTION_URL/,
  )
})

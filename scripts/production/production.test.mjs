import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync, rmSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { entryFixture } from '../lib/entry-fixture.mjs'
import { checkRelease } from './check-release.mjs'
import {
  checkEnvs,
  checkSiteVars,
  parseJsonc,
  parsePlausibleSites,
  resolvePlausibleSite,
  wranglerEnvProblems,
} from './check-wrangler-envs.mjs'
import { stagingPresence } from './staging-presence.mjs'
import {
  buildChecks,
  keyTables,
  migrationCount,
  PRODUCTION_PG_MAJOR,
  pgEnv,
  verifyRestore,
} from './verify-restore.mjs'

/** 只验证单项规则的最小 web 配置：三个环境都带版本元数据绑定。 */
const versionMetadata = { binding: 'CF_VERSION_METADATA' }

const wrangler = (app) =>
  parseJsonc(readFileSync(new URL(`../../apps/${app}/wrangler.jsonc`, import.meta.url), 'utf8'))

/**
 * 跨环境规则用的完整独立 web 夹具（顶层、staging、production 齐全），不读本仓库配置：
 * 不带预发的衍生项目同样能跑这些用例。
 */
const webFixture = () => {
  const env = (suffix, { kv, hyperdrive, vars }) => ({
    kv_namespaces: [{ binding: 'CACHE', id: kv }],
    hyperdrive: [{ binding: 'HYPERDRIVE', id: hyperdrive }],
    queues: { producers: [{ binding: 'EMAIL_QUEUE', queue: `acme-email${suffix}` }] },
    // main 起 web 每个环境都要声明版本元数据绑定（check-wrangler-envs REQUIRED_VERSION_METADATA）
    version_metadata: { binding: 'CF_VERSION_METADATA' },
    vars,
  })
  return {
    ...env('', {
      kv: 'a'.repeat(32),
      hyperdrive: 'b'.repeat(32),
      vars: { UI_PREVIEW: 'true' },
    }),
    env: {
      staging: env('-staging', {
        kv: 'c'.repeat(32),
        hyperdrive: 'd'.repeat(32),
        vars: { APP_URL: 'https://staging.acme.example', UI_PREVIEW: 'true' },
      }),
      production: env('-production', {
        kv: 'e'.repeat(32),
        hyperdrive: '1'.repeat(32),
        vars: { APP_URL: 'https://acme.example' },
      }),
    },
  }
}

test('JSONC parser keeps // inside strings and drops comments and trailing commas', () => {
  assert.deepEqual(parseJsonc('{ "url": "https://a.b", // c\n "x": [1, 2,], /* d */ }'), {
    url: 'https://a.b',
    x: [1, 2],
  })
  // 字符串里的逗号加括号不是尾逗号
  const strings = { x: 'a,]', y: ['b, }', 'c,"]', '// d,]'] }
  assert.deepEqual(
    parseJsonc('{ "x": "a,]", /* ,] */ "y": ["b, }", "c,\\"]", "// d,]", // ,}\n ], }'),
    strings,
  )
})

test('real web and jobs configs keep production aligned with staging', () => {
  for (const app of ['web', 'jobs']) assert.deepEqual(checkEnvs(app, wrangler(app)), [])
})

test('cross-environment fixture is clean before any change', () => {
  assert.deepEqual(checkEnvs('web', webFixture()), [])
})

test('web 与 jobs 的预发、生产都不能写同一个域名，大小写不同也算', () => {
  for (const app of ['web', 'jobs']) {
    const config = webFixture()
    config.env.staging.routes = [{ pattern: 'staging.acme.example', custom_domain: true }]
    config.env.production.routes = [{ pattern: 'acme.example', custom_domain: true }]
    const before = checkEnvs(app, config)
    config.env.production.routes.push({ pattern: 'Staging.acme.example', custom_domain: true })
    assert.deepEqual(
      checkEnvs(app, config).filter((problem) => !before.includes(problem)),
      [`${app}: staging and production share route staging.acme.example`],
    )
  }
})

test('production drift, staging reuse and forbidden vars are reported', () => {
  const config = webFixture()
  const production = config.env.production
  production.kv_namespaces = []
  config.env.staging.hyperdrive[0].id = 'f'.repeat(32)
  production.hyperdrive[0].id = config.env.staging.hyperdrive[0].id
  production.queues.producers[0].queue = 'email-staging'
  production.vars.PAYMENT_MODE = 'live'
  production.vars.UI_PREVIEW = 'true'
  const problems = checkEnvs('web', config)
  assert.ok(problems.includes('web: production is missing binding kv:CACHE'))
  assert.ok(problems.some((line) => line.includes('reuses staging resource id')))
  assert.ok(problems.includes('web: production references staging value email-staging'))
  assert.ok(problems.includes('web: production must not set PAYMENT_MODE'))
  assert.ok(problems.includes('web: production must not set UI_PREVIEW'))
})

test('a project without staging compares production bindings with the top level', () => {
  for (const app of ['web', 'jobs']) {
    const config = wrangler(app)
    delete config.env.staging
    assert.deepEqual(checkEnvs(app, config), [])
  }
  const config = wrangler('web')
  delete config.env.staging
  config.env.production.kv_namespaces = []
  config.env.production.vars.AI_FAULT_INJECTION = 'enabled'
  const problems = checkEnvs('web', config)
  assert.ok(
    problems.includes(
      'web: production is missing binding kv:CACHE (compared with top-level; this project has no staging)',
    ),
  )
  assert.ok(problems.includes('web: production must not set AI_FAULT_INJECTION'))
  assert.ok(!problems.some((line) => /staging is missing|env\.staging/.test(line)))
  // 不带预发时版本元数据绑定照样逐环境检查：production 漏声明 CF_VERSION_METADATA 要失败（drop-derived-staging 1.7）
  const noVersion = wrangler('web')
  delete noVersion.env.staging
  delete noVersion.env.production.version_metadata
  assert.deepEqual(checkEnvs('web', noVersion), [
    'web: production must declare "version_metadata": { "binding": "CF_VERSION_METADATA" }',
  ])
  const web = wrangler('web')
  const jobs = wrangler('jobs')
  delete web.env.staging
  delete jobs.env.staging
  assert.deepEqual(checkSiteVars(web, jobs), [])
  delete web.env.production
  assert.deepEqual(checkEnvs('web', web), ['web: env.production is required'])
})

test('without staging, production rules still apply: no workers.dev, no -staging names, valid site maps', () => {
  const config = webFixture()
  delete config.env.staging
  assert.deepEqual(checkEnvs('web', config), [])
  const production = config.env.production
  production.queues.producers[0].queue = 'acme-email-staging'
  production.vars.APP_URL = 'https://acme-web.example.workers.dev'
  production.vars.PLAUSIBLE_SITES = 'acme.example'
  production.vars.PVUV_SITES = 'acme.example=site_a,'
  production.vars.PVUV_SITE = 'a b'
  const problems = checkEnvs('web', config)
  assert.ok(problems.includes('web: production references staging value acme-email-staging'))
  assert.ok(
    problems.includes(
      'web: production references staging value https://acme-web.example.workers.dev',
    ),
  )
  assert.ok(problems.some((line) => line.startsWith('web: env.production PLAUSIBLE_SITES ')))
  assert.ok(problems.some((line) => line.startsWith('web: env.production PVUV_SITES ')))
  assert.ok(problems.includes('web: env.production PVUV_SITE "a b" is not a valid site id'))
  assert.ok(!problems.some((line) => /staging and production share|env\.staging/.test(line)))
})

test('generator placeholder ids shared by staging and production are not staging reuse', () => {
  const config = webFixture()
  const placeholder = `${'0'.repeat(24)}00000003`
  config.env.staging.kv_namespaces[0].id = placeholder
  config.env.production.kv_namespaces[0].id = placeholder
  assert.deepEqual(checkEnvs('web', config), [])
  // 真实 ID 复用仍然报告
  config.env.staging.hyperdrive[0].id = 'f'.repeat(32)
  config.env.production.hyperdrive[0].id = config.env.staging.hyperdrive[0].id
  assert.ok(checkEnvs('web', config).some((line) => line.includes('reuses staging resource id')))
})

test('native ratelimits are rejected in every environment of every app', () => {
  for (const environment of ['top-level', 'staging', 'production']) {
    const config = webFixture()
    const env = environment === 'top-level' ? config : config.env[environment]
    env.ratelimits = [{ name: 'RL_X', namespace_id: '1', simple: { limit: 30, period: 60 } }]
    assert.match(
      checkEnvs('web', config).join('\n'),
      new RegExp(`web: ${environment} must not declare ratelimits`),
    )
  }
})

test('the local demo switch is rejected in every environment', () => {
  for (const environment of ['top-level', 'staging', 'production']) {
    const config = webFixture()
    const env = environment === 'top-level' ? config : config.env[environment]
    env.vars = { ...env.vars, LOCAL_DEMO: '1' }
    assert.match(
      checkEnvs('web', config).join('\n'),
      new RegExp(`web: ${environment} must not set LOCAL_DEMO`),
    )
  }
})

test('production must bind the same Durable Objects as staging', () => {
  const config = webFixture()
  config.env.staging.durable_objects = { bindings: [{ name: 'RATE_LIMITER', class_name: 'C' }] }
  assert.deepEqual(checkEnvs('web', config), [
    'web: production is missing binding durable-object:RATE_LIMITER',
  ])
})

test('web declares CF_VERSION_METADATA in every environment, checked one by one', () => {
  const envOf = (config, environment) =>
    environment === 'top-level' ? config : config.env[environment]
  const message = (environment) =>
    `web: ${environment} must declare "version_metadata": { "binding": "CF_VERSION_METADATA" }`
  // 环境列表取自实际配置：模板带 staging，新生成的衍生项目默认没有 env.staging
  const named = Object.keys(wrangler('web').env)
  assert.ok(named.includes('production'))
  // 单个环境漏绑（含顶层）
  for (const environment of ['top-level', ...named]) {
    const config = wrangler('web')
    delete envOf(config, environment).version_metadata
    assert.ok(checkEnvs('web', config).includes(message(environment)), environment)
  }
  // 各环境同时漏绑、同时错绑：环境互比看不出来，逐环境核对要报出（无预发时即 production 单独漏绑、错绑）
  const missing = wrangler('web')
  const wrong = wrangler('web')
  for (const environment of named) {
    delete missing.env[environment].version_metadata
    wrong.env[environment].version_metadata = { binding: 'VERSION' }
  }
  for (const config of [missing, wrong]) {
    const problems = checkEnvs('web', config)
    for (const environment of named) assert.ok(problems.includes(message(environment)), environment)
  }
  // jobs 不要求
  assert.deepEqual(checkEnvs('jobs', wrangler('jobs')), [])
})

test('an unterminated block comment is a parse error, not a hang', () => {
  // 旧实现在这里死循环，同进程里的断言等不到结果：放进子进程并限时
  const module = new URL('./check-wrangler-envs.mjs', import.meta.url).href
  const result = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { parseJsonc } from ${JSON.stringify(module)}
try { parseJsonc('{ "name": "web" } /* tail'); console.log('parsed') }
catch (error) { console.log(error.name + ': ' + error.message) }`,
    ],
    { encoding: 'utf8', timeout: 5_000 },
  )
  assert.equal(result.signal, null, '解析未闭合注释超时')
  assert.match(result.stdout, /SyntaxError: Unterminated \/\* comment/)
})

test('check-wrangler-envs fails on a config that cannot be parsed instead of passing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wrangler-envs-'))
  try {
    for (const app of ['web', 'jobs']) {
      await mkdir(join(root, 'apps', app), { recursive: true })
      await writeFile(join(root, 'apps', app, 'wrangler.jsonc'), JSON.stringify(wrangler(app)))
    }
    assert.deepEqual(wranglerEnvProblems(root), [])
    await writeFile(join(root, 'apps/web/wrangler.jsonc'), '{ "name": "web", ')
    assert.match(
      wranglerEnvProblems(root).join(),
      /web: apps\/web\/wrangler\.jsonc cannot be parsed/,
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('jobs must close its workers.dev and preview addresses in every deployed environment', () => {
  for (const environment of ['staging', 'production'])
    for (const [key, value] of [
      ['workers_dev', undefined],
      ['preview_urls', true],
    ]) {
      const jobs = wrangler('jobs')
      if (!jobs.env[environment]) continue
      jobs.env[environment][key] = value
      assert.ok(
        checkEnvs('jobs', jobs).includes(
          `jobs: ${environment} must declare "${key}": false (jobs has no public address)`,
        ),
      )
    }
})

test('production jobs must declare a Cron profile that matches its triggers', () => {
  const missing = wrangler('jobs')
  delete missing.env.production.vars.CRON_PROFILE
  assert.ok(
    checkEnvs('jobs', missing).includes(
      'jobs: production CRON_PROFILE must be declared as reduced or default',
    ),
  )
  const mismatch = wrangler('jobs')
  mismatch.env.production.triggers.crons = ['*/5 * * * *']
  assert.ok(
    checkEnvs('jobs', mismatch).includes(
      'jobs: production crons do not match CRON_PROFILE=reduced',
    ),
  )
})

const sha = 'a'.repeat(40)

function run(overrides = {}) {
  const lines = []
  const deps = {
    isOnMain: async () => true,
    stagingRuns: async () => [{ head_sha: sha, status: 'completed', conclusion: 'success' }],
    ciRuns: async () => [
      {
        head_sha: sha,
        head_branch: 'main',
        event: 'push',
        status: 'completed',
        conclusion: 'success',
      },
    ],
    write: (line) => lines.push(line),
    ...overrides,
  }
  const target = 'sha' in overrides ? overrides.sha : sha
  return checkRelease(target, deps).then((code) => ({ code, lines }))
}

test('accepts a main commit with a successful staging deployment', async () => {
  const { code, lines } = await run()
  assert.equal(code, 0)
  assert.match(lines[0], /deployed to staging/)
})

test('rejects a commit that is not on main before querying staging runs', async () => {
  let queried = false
  const { code, lines } = await run({
    isOnMain: async () => false,
    stagingRuns: async () => {
      queried = true
      return []
    },
  })
  assert.equal(code, 1)
  assert.equal(queried, false)
  assert.match(lines[0], /not on main/)
})

test('rejects a commit without a successful staging deployment of the same SHA', async () => {
  const other = 'b'.repeat(40)
  for (const runs of [
    [],
    [{ head_sha: sha, status: 'completed', conclusion: 'failure' }],
    [{ head_sha: other, status: 'completed', conclusion: 'success' }],
    [{ head_sha: sha, status: 'in_progress', conclusion: null }],
  ]) {
    const { code, lines } = await run({ stagingRuns: async () => runs })
    assert.equal(code, 1)
    assert.match(lines[0], /no successful Deploy staging run/)
  }
})

test('预发成功按实际部署的目标认：有标题只看标题，没有标题的旧记录按 head_sha', async () => {
  const [a, b] = [sha, 'b'.repeat(40)]
  const run_ = (head_sha, target, conclusion = 'success') => ({
    head_sha,
    head_branch: 'main',
    display_title: target ? `Deploy staging target ${target}` : 'Deploy staging',
    status: 'completed',
    conclusion,
  })
  const passes = async (runs, commit) =>
    (
      await run({
        stagingRuns: async () => runs,
        ciRuns: async () => [
          {
            head_sha: commit,
            head_branch: 'main',
            event: 'push',
            status: 'completed',
            conclusion: 'success',
          },
        ],
        sha: commit,
      })
    ).code === 0
  for (const [name, runs, expected] of [
    // 连续合并：A 的自动预发挂在 B 上，B 自己的预发失败
    ['自动', [run_(b, a), run_(b, b, 'failure')], [true, false]],
    ['手动留空：目标就是 main 当前提交', [run_(b, b)], [false, true]],
    ['手动重发旧提交 A，记录挂在 main 当前提交 B 上', [run_(b, a)], [true, false]],
    ['升级前的旧记录没有写目标', [run_(a)], [true, false]],
    ['别的分支上手动跑的不算', [{ ...run_(b, a), head_branch: 'feature' }], [false, false]],
    [
      '标题只有前缀或多了字',
      [{ ...run_(a), display_title: `Deploy staging target ${a}x` }],
      [false, false],
    ],
  ])
    assert.deepEqual([await passes(runs, a), await passes(runs, b)], expected, name)
})

test('a repository without staging releases main commits that passed CI without querying staging', async () => {
  let queried = false
  const { code, lines } = await run({
    hasStaging: false,
    stagingRuns: async () => {
      queried = true
      return []
    },
  })
  assert.equal(code, 0)
  assert.equal(queried, false)
  assert.match(lines[0], /has no staging deployment/)
})

test('a repository without staging still rejects commits off main or with failed CI', async () => {
  assert.equal((await run({ hasStaging: false, isOnMain: async () => false })).code, 1)
  const failed = await run({
    hasStaging: false,
    phase: 'live',
    ciRuns: async () => [
      {
        head_sha: sha,
        head_branch: 'main',
        event: 'push',
        status: 'completed',
        conclusion: 'failure',
      },
    ],
  })
  assert.equal(failed.code, 1)
})

test('stagingPresence: 完整有预发、完整无预发都能判断，只删了一部分（半残）报错', async () => {
  const root = await mkdtemp(join(tmpdir(), 'release-staging-'))
  const layout = async ({ workflow, web, jobs }) => {
    await rm(root, { recursive: true, force: true })
    for (const [app, staging] of [
      ['web', web],
      ['jobs', jobs],
    ]) {
      await mkdir(join(root, 'apps', app), { recursive: true })
      const env = { production: { vars: {} }, ...(staging ? { staging: { vars: {} } } : {}) }
      // 带注释的 JSONC，与真实配置同一种写法
      await writeFile(
        join(root, 'apps', app, 'wrangler.jsonc'),
        `// ${app}\n${JSON.stringify({ env })}\n`,
      )
    }
    await mkdir(join(root, '.github/workflows'), { recursive: true })
    if (workflow) await writeFile(join(root, '.github/workflows/deploy-staging.yml'), 'name: x\n')
  }
  try {
    await layout({ workflow: true, web: true, jobs: true })
    assert.equal(stagingPresence(root), true)
    await layout({ workflow: false, web: false, jobs: false })
    assert.equal(stagingPresence(root), false)
    // 只删了工作流：两份配置还带 env.staging
    await layout({ workflow: false, web: true, jobs: true })
    assert.throws(
      () => stagingPresence(root),
      /预发配置不完整：有 apps\/web\/wrangler\.jsonc env\.staging、apps\/jobs\/wrangler\.jsonc env\.staging，缺 \.github\/workflows\/deploy-staging\.yml/,
    )
    // 只删了一份配置里的预发
    await layout({ workflow: true, web: true, jobs: false })
    assert.throws(() => stagingPresence(root), /缺 apps\/jobs\/wrangler\.jsonc env\.staging/)
    // 本仓库自身三者一致
    assert.doesNotThrow(() => stagingPresence())
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('rejects abbreviated or malformed SHAs', async () => {
  for (const value of [undefined, '', 'abc1234', 'z'.repeat(40)]) {
    const { code } = await run({ sha: value })
    assert.equal(code, 1)
  }
})

test('backup probe client and restore check follow the production Postgres major version', () => {
  // backup.sh 先用探测镜像读服务器版本：探测客户端不得低于生产主版本，否则连版本都读不出
  const backup = readFileSync(new URL('./backup.sh', import.meta.url), 'utf8')
  const probe = /PROBE_IMAGE=\$\{BACKUP_PG_PROBE_IMAGE:-postgres:(\d+)\}/.exec(backup)
  assert.ok(probe, 'backup.sh must declare the probe image')
  assert.ok(
    Number(probe[1]) >= PRODUCTION_PG_MAJOR,
    'raise the backup probe image to the production major',
  )
  // 运维手册 §1 写明的生产主版本与常量一致
  const runbook = readFileSync(
    new URL('../../docs/runbooks/production-neon.md', import.meta.url),
    'utf8',
  )
  assert.match(runbook, new RegExp(`创建独立项目 \\S+、Postgres ${PRODUCTION_PG_MAJOR}`))
  assert.match(
    buildChecks({ expectedMigrations: 1 })[0].sql,
    new RegExp(`>= ${PRODUCTION_PG_MAJOR * 10000}`),
  )
})

test('restore checks compare migrations with the journal and add role checks only on request', () => {
  assert.equal(migrationCount(JSON.stringify({ entries: [{}, {}, {}] })), 3)
  const base = buildChecks({ expectedMigrations: 16 })
  assert.deepEqual(
    base.map((check) => check.name),
    ['pg_version', 'migrations', 'business_tables', 'constraints', 'credits_balance'],
  )
  assert.match(base[1].sql, /count\(\*\) = 16 FROM drizzle\.__drizzle_migrations/)
  assert.deepEqual(
    buildChecks({ expectedMigrations: 16, roles: true })
      .slice(-2)
      .map((check) => check.name),
    ['roles', 'role_permissions'],
  )
})

test('restore connection is split into PG env vars', () => {
  assert.deepEqual(pgEnv('postgresql://ro%40x:p%2Fw@db.example:6543/saas?sslmode=require'), {
    PGHOST: 'db.example',
    PGPORT: '6543',
    PGUSER: 'ro@x',
    PGPASSWORD: 'p/w',
    PGDATABASE: 'saas',
    PGSSLMODE: 'require',
  })
})

test('restore verification fails when any check is false and never prints credentials', () => {
  const lines = []
  const code = verifyRestore({
    url: 'postgresql://readonly:secret-pw@db.example/saas',
    write: (line) => lines.push(line),
    run: (sql) => {
      if (sql.startsWith('SELECT count(*) FROM public')) return { ok: true, value: '7' }
      if (sql.includes('credit_ledger')) return { ok: true, value: 'f' }
      return { ok: true, value: 't' }
    },
  })
  assert.equal(code, 1)
  assert.ok(lines.includes('{"check":"credits_balance","ok":false}'))
  assert.equal(lines.filter((line) => line.includes('"rows":7')).length, keyTables.length)
  assert.ok(lines.every((line) => !line.includes('secret-pw') && !line.includes('db.example')))
})

test('production requires successful main push CI in addition to staging', async () => {
  const { code } = await run({ ciRuns: async () => [] })
  assert.equal(code, 1)
})

test('testing CI bypass still requires main ancestry and staging success', async () => {
  assert.equal((await run({ phase: 'testing', isOnMain: async () => false })).code, 1)
  assert.equal((await run({ phase: 'testing', stagingRuns: async () => [] })).code, 1)
})

test('site vars: staging must not share production site settings, web and jobs must agree', () => {
  const env = (vars) => ({
    version_metadata: versionMetadata,
    env: {
      staging: { vars, version_metadata: versionMetadata },
      production: {
        vars: { APP_URL: 'https://a.example', PLAUSIBLE_DOMAIN: 'a' },
        version_metadata: versionMetadata,
      },
    },
  })
  assert.match(checkEnvs('web', env({ APP_URL: 'https://a.example' })).join(), /share APP_URL/)
  assert.match(
    checkEnvs('web', env({ APP_URL: 'https://s.example', PLAUSIBLE_DOMAIN: 'a' })).join(),
    /share PLAUSIBLE_DOMAIN/,
  )
  assert.deepEqual(
    checkEnvs('web', env({ APP_URL: 'https://s.example', PLAUSIBLE_DOMAIN: 'a-staging' })),
    [],
  )
  const web = env({ APP_URL: 'https://s.example', PLAUSIBLE_DOMAIN: 'a-staging' })
  assert.deepEqual(checkSiteVars(web, web), [])
  assert.match(
    checkSiteVars(web, env({ APP_URL: 'https://s.example', PLAUSIBLE_DOMAIN: 'other' })).join(),
    /disagree on PLAUSIBLE_DOMAIN/,
  )
})

// 与 @saas/config 的 analytics.test.ts 读取同一份用例，门禁与运行时解析不能各自漂移。
const sitesCases = JSON.parse(
  readFileSync(
    new URL('../../packages/config/src/plausible-sites.cases.json', import.meta.url),
    'utf8',
  ),
).cases
for (const item of sitesCases)
  test(`PLAUSIBLE_SITES shared case: ${item.name}`, () => {
    const parsed = parsePlausibleSites(item.raw)
    if (item.error) {
      assert.ok(parsed.error)
      return
    }
    assert.deepEqual(parsed, { sites: item.sites })
    for (const [host, fallback, expected] of item.resolve ?? [])
      assert.equal(resolvePlausibleSite(parsed.sites, fallback, host), expected)
  })

test('site vars: PLAUSIBLE_SITES must parse, stay apart across environments and match in web/jobs', () => {
  const config = (staging, production) => ({
    version_metadata: versionMetadata,
    env: {
      staging: {
        vars: { APP_URL: 'https://s.example', ...staging },
        version_metadata: versionMetadata,
      },
      production: {
        vars: { APP_URL: 'https://a.example', ...production },
        version_metadata: versionMetadata,
      },
    },
  })
  const production = { PLAUSIBLE_SITES: 'a.example=a,b.example=b' }
  assert.deepEqual(checkEnvs('web', config({}, production)), [])
  assert.deepEqual(
    checkEnvs('web', config({ PLAUSIBLE_SITES: 's.a.example=a-staging' }, production)),
    [],
  )
  assert.match(
    checkEnvs('web', config({ PLAUSIBLE_SITES: 's.example=b' }, production)).join(),
    /share Plausible site b/,
  )
  // staging 兜底等于生产映射里的 site，同样串站。
  assert.match(
    checkEnvs('web', config({ PLAUSIBLE_DOMAIN: 'a' }, production)).join(),
    /share Plausible site a/,
  )
  assert.match(
    checkEnvs('web', config({ PLAUSIBLE_SITES: 'x.example=a' }, { PLAUSIBLE_DOMAIN: 'a' })).join(),
    /share Plausible site a/,
  )
  for (const bad of ['a.example', '=a', 'a.example=a,'])
    assert.match(
      checkEnvs('web', config({}, { PLAUSIBLE_SITES: bad })).join(),
      /env\.production PLAUSIBLE_SITES/,
    )
  const web = config({}, production)
  assert.deepEqual(checkSiteVars(web, web), [])
  assert.match(
    checkSiteVars(web, config({}, { PLAUSIBLE_SITES: 'a.example=a' })).join(),
    /production: web and jobs disagree on PLAUSIBLE_SITES/,
  )
})

test('pvuv vars: PVUV_SITES must parse, PVUV_SITE must be one id, staging and production never share a site (add-growth-autoprovision 3.3)', () => {
  const config = (staging, production) => ({
    version_metadata: versionMetadata,
    env: {
      staging: {
        vars: { APP_URL: 'https://s.example', ...staging },
        version_metadata: versionMetadata,
      },
      production: {
        vars: { APP_URL: 'https://a.example', ...production },
        version_metadata: versionMetadata,
      },
    },
  })
  // 未配置（空值）时不报任何问题
  assert.deepEqual(
    checkEnvs('web', config({ PVUV_SITE: '', PVUV_SITES: '' }, { PVUV_SITE: '', PVUV_SITES: '' })),
    [],
  )
  const production = { PVUV_SITES: 'a.example=site_a,www.b.example=site_b' }
  assert.deepEqual(checkEnvs('web', config({ PVUV_SITE: 'site_staging' }, production)), [])
  assert.deepEqual(checkEnvs('web', config({}, { PVUV_SITE: 'site_a' })), [])
  assert.match(
    checkEnvs('web', config({ PVUV_SITE: 'site_b' }, production)).join(),
    /staging and production share pvuv site site_b/,
  )
  assert.match(
    checkEnvs('web', config({ PVUV_SITES: 's.example=site_a' }, production)).join(),
    /share pvuv site site_a/,
  )
  assert.match(
    checkEnvs('web', config({ PVUV_SITE: 'site_x' }, { PVUV_SITE: 'site_x' })).join(),
    /share pvuv site site_x/,
  )
  for (const bad of ['a.example', '=a', 'a.example=a,', 'a.example=a,a.example=b'])
    assert.match(
      checkEnvs('web', config({}, { PVUV_SITES: bad })).join(),
      /env\.production PVUV_SITES/,
    )
  assert.match(
    checkEnvs('web', config({ PVUV_SITE: 'a b' }, {})).join(),
    /env\.staging PVUV_SITE "a b" is not a valid site id/,
  )
  // 本仓库的 wrangler：实际存在的环境都为空值
  const web = wrangler('web')
  for (const environment of ['staging', 'production'].filter((name) => web.env[name])) {
    assert.equal(web.env[environment].vars.PVUV_SITE, '')
    assert.equal(web.env[environment].vars.PVUV_SITES, '')
  }
  assert.deepEqual(checkEnvs('web', web), [])
})

test('UI_PREVIEW opens /dev/ui in development and staging only (add-ui-design-system D6)', () => {
  const config = wrangler('web')
  assert.equal(config.vars.UI_PREVIEW, 'true')
  if (config.env.staging) assert.equal(config.env.staging.vars.UI_PREVIEW, 'true')
  assert.equal('UI_PREVIEW' in config.env.production.vars, false)
  assert.equal('UI_PREVIEW' in (wrangler('jobs').env.production.vars ?? {}), false)
})

test('发布命令入口按真实文件布局决定是否查预发：有预发要求预发成功，无预发只查 CI，半残停下', () => {
  const sha = 'b'.repeat(40)
  const success = JSON.stringify({
    head_sha: sha,
    head_branch: 'main',
    event: 'push',
    status: 'completed',
    conclusion: 'success',
  })
  const scripts = [
    'scripts/lib/is-main.mjs',
    'scripts/deploy/resources-lib.mjs',
    'scripts/production/check-wrangler-envs.mjs',
    'scripts/production/staging-presence.mjs',
    'scripts/production/release-policy.mjs',
    'scripts/production/check-release.mjs',
  ]
  // 替身 gh：按查询的工作流返回对应运行记录；替身 git：提交都在 main 上
  const bins = {
    gh: 'case "$*" in */jobs\\?*) echo success ;; *deploy-staging.yml*) printf "%s" "$STAGING_RUNS" ;; *) printf "%s" "$CI_RUNS" ;; esac',
    git: 'case "$1" in show) echo 2026-12-01T00:00:00Z ;; esac',
  }
  const release = (staging, runs) => {
    const fixture = entryFixture({ staging, scripts, bins })
    try {
      const result = fixture.run('scripts/production/check-release.mjs', [sha], {
        GITHUB_REPOSITORY: 'acme/app',
        RELEASE_PHASE: 'live',
        RELEASE_BYPASS: 'none',
        STAGING_RUNS: runs.staging ?? '',
        CI_RUNS: runs.ci ?? '',
      })
      return { ...result, queried: fixture.calls().filter((line) => line.startsWith('gh ')) }
    } finally {
      rmSync(fixture.root, { recursive: true, force: true })
    }
  }

  const full = release('full', { staging: success, ci: success })
  assert.equal(full.code, 0, full.out)
  assert.ok(full.queried.some((line) => line.includes('deploy-staging.yml')))
  const fullWithoutStaging = release('full', { ci: success })
  assert.equal(fullWithoutStaging.code, 1, fullWithoutStaging.out)
  assert.match(fullWithoutStaging.out, /no successful Deploy staging run/)

  const none = release('none', { ci: success })
  assert.equal(none.code, 0, none.out)
  assert.match(none.out, /no staging deployment/)
  assert.ok(!none.queried.some((line) => line.includes('deploy-staging.yml')))
  assert.ok(none.queried.some((line) => line.includes('ci.yml')))
  assert.equal(release('none', {}).code, 1)

  const half = release('half', { staging: success, ci: success })
  assert.notEqual(half.code, 0)
  assert.match(half.out, /预发配置不完整/)
  assert.deepEqual(half.queried, [])
})

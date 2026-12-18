import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { parseJsonc } from '../production/check-wrangler-envs.mjs'
import { runCommand } from './lib/exec.mjs'
import { createFixtureRepo, FIXTURE_WRANGLER } from './lib/fixture-repo.mjs'
import { createRedactor } from './lib/redact.mjs'
import { ArgumentError, exitCodeFor, runSteps, STATUS, selectSteps } from './lib/steps.mjs'
import {
  environmentTarget,
  foreignAppUrlNotice,
  loadTargets,
  repoNameFromRemote,
  resolveProjectName,
} from './lib/targets.mjs'
import { parseArgs, resolveDays, run } from './provision.mjs'
import {
  combineFetch,
  fakeBing,
  fakeCloudflareDns,
  fakeGoogle,
  runProvision,
} from './steps/cloudflare-dns.fakes.mjs'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))

/** 夹具仓库（package.json name 为 fixture-pkg，production APP_URL 为 https://example.org），全部用例结束后删除。 */
const fixtureRoots = []
after(() => {
  for (const root of fixtureRoots) rmSync(root, { recursive: true, force: true })
})
function fixtureRoot(files) {
  const root = createFixtureRepo(files)
  fixtureRoots.push(root)
  return root
}
/** 夹具配置去掉 env.staging（新生成的项目形态） */
const WRANGLER_WITHOUT_STAGING = (() => {
  const config = parseJsonc(FIXTURE_WRANGLER)
  delete config.env.staging
  return JSON.stringify(config, null, 2)
})()

const FAKE_SECRET = 'fake-secret-value-0123456789'

function step(id, status, extra = {}) {
  return {
    id,
    label: id,
    scope: 'production',
    run: async () => ({ status, summary: id }),
    ...extra,
  }
}

function makeRegistry(statuses) {
  return [
    ...Object.entries(statuses).map(([id, status]) => step(id, status)),
    {
      id: 'manifest',
      label: 'manifest',
      scope: 'summary',
      run: async () => ({ status: 'ok', summary: '' }),
    },
  ]
}

const fakeTargets = {
  template: null,
  environments: {
    production: environmentTarget('production', { APP_URL: 'https://example.org' }),
    staging: environmentTarget('staging', { APP_URL: 'https://staging.example.org' }),
  },
  adminMcp: { enabled: true, maxTokenDays: 365 },
  analytics: { enabled: true, tool: 'plausible', goals: [], props: [] },
}

async function runWith(argv, registry, extra = {}) {
  const out = []
  const err = []
  const dir = mkdtempSync(join(tmpdir(), 'growth-'))
  try {
    const code = await run([...argv, '--manifest-dir', dir], {
      root: fixtureRoot(),
      registry,
      targets: fakeTargets,
      env: { GROWTH_PROJECT: 'demo' },
      keychain: {
        read: async () => ({ ok: false, reason: 'missing', message: 'missing' }),
        write: async () => {},
      },
      exec: async () => ({ code: 1, stdout: '', stderr: '' }),
      stdout: (text) => out.push(text),
      stderr: (text) => err.push(text),
      ...extra,
    })
    return { code, out: out.join('\n'), err: err.join('\n') }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe('parseArgs', () => {
  it('默认计划模式、两个环境', () => {
    const options = parseArgs([])
    assert.deepEqual(options.environments, ['production', 'staging'])
    assert.equal(options.apply, false)
    assert.equal(options.timezone, 'Etc/UTC')
  })

  it('--only 与 --skip 互斥', () => {
    assert.throws(() => parseArgs(['--only', 'pvuv', '--skip', 'gsc']), /不能同时使用/)
  })

  it('拒绝未知参数、未知步骤、内部步骤和错误的环境', () => {
    assert.throws(() => parseArgs(['--force']), ArgumentError)
    assert.throws(() => parseArgs(['--only', 'nope']), /未知步骤 nope/)
    assert.throws(() => parseArgs(['--skip', 'cloudflare-dns']), /未知步骤/)
    assert.throws(() => parseArgs(['--env', 'dev']), /--env/)
    assert.throws(() => parseArgs(['--env']), /需要一个值/)
  })

  it('--app-url 需要单一环境且为 https', () => {
    assert.throws(() => parseArgs(['--app-url', 'https://a.example']), /--env/)
    assert.throws(
      () => parseArgs(['--env', 'production', '--app-url', 'http://a.example']),
      /https/,
    )
    assert.equal(
      parseArgs(['--env=production', '--app-url=https://a.example']).appUrl,
      'https://a.example',
    )
  })

  it('--days 必须是正整数，上限取 maxTokenDays', () => {
    assert.throws(() => parseArgs(['--days', '0']), /正整数/)
    assert.equal(resolveDays(undefined, { enabled: true, maxTokenDays: 30 }), 30)
    assert.equal(resolveDays(undefined, { enabled: true, maxTokenDays: 365 }), 90)
    assert.throws(() => resolveDays(31, { enabled: true, maxTokenDays: 30 }), /不能超过 30/)
  })

  it('--timezone 必须是有效的 IANA 时区，默认 Etc/UTC', () => {
    assert.equal(parseArgs([]).timezone, 'Etc/UTC')
    assert.equal(parseArgs(['--timezone', 'Asia/Taipei']).timezone, 'Asia/Taipei')
    assert.equal(parseArgs(['--timezone', 'Etc/UTC']).timezone, 'Etc/UTC')
    for (const bad of ['Mars/Base', '+08:00', 'asia/taipei', 'Asia/Taipei"; rm', ''])
      assert.throws(() => parseArgs(['--timezone', bad]), /IANA 时区|需要一个值/, bad)
  })

  it('无效的 --timezone 以参数错误退出（退出码 2），不运行任何步骤', async () => {
    const ran = []
    const registry = [
      { id: 'plausible', scope: 'env', run: async () => ran.push('plausible') },
      { id: 'manifest', scope: 'summary', run: async () => ran.push('manifest') },
    ]
    const err = []
    const code = await run(['--timezone', 'Mars/Base'], {
      root: fixtureRoot(),
      registry,
      targets: fakeTargets,
      env: { GROWTH_PROJECT: 'demo' },
      stdout: () => {},
      stderr: (text) => err.push(text),
    })
    assert.equal(code, 2)
    assert.deepEqual(ran, [])
    assert.match(err.join('\n'), /IANA 时区/)
  })

  it('login 子命令', () => {
    assert.deepEqual(parseArgs(['login', 'google']), { command: 'login', provider: 'google' })
    assert.throws(() => parseArgs(['login']), /未知命令/)
  })
})

describe('步骤选择与依赖', () => {
  const registry = [
    step('a', 'ok'),
    step('dns', 'ok', { internal: true }),
    step('b', 'ok', { deps: ['dns'] }),
    step('c', 'ok', { uses: ['dns'] }),
    step('manifest', 'ok', { scope: 'summary' }),
  ]

  it('--only 带上依赖与 manifest', () => {
    assert.deepEqual(selectSteps(registry, { only: ['b'] }), ['dns', 'b', 'manifest'])
    assert.deepEqual(selectSteps(registry, { only: ['c'] }), ['dns', 'c', 'manifest'])
  })

  it('--skip manifest 时不运行 manifest', () => {
    assert.deepEqual(selectSteps(registry, { skip: ['manifest'] }), ['a', 'dns', 'b', 'c'])
  })

  it('硬依赖阻塞会传递，软依赖不会', async () => {
    const chain = [
      step('dns', 'blocked', { internal: true }),
      step('b', 'ok', { deps: ['dns'] }),
      step('d', 'ok', { deps: ['b'] }),
      step('c', 'ok', { uses: ['dns'] }),
    ]
    const results = await runSteps(chain, ['dns', 'b', 'd', 'c'], {
      environments: ['production'],
      redact: createRedactor(),
    })
    assert.equal(results.get('b').status, STATUS.blocked)
    assert.match(results.get('b').summary, /依赖的步骤 dns 未就绪/)
    assert.equal(results.get('d').status, STATUS.blocked)
    assert.equal(results.get('c').status, STATUS.ok)
  })

  it('步骤抛错记为 failed，错误信息经过 redact', async () => {
    const redact = createRedactor()
    redact.add(FAKE_SECRET)
    const boom = {
      id: 'x',
      scope: 'production',
      run: async () => {
        throw new Error(`bad ${FAKE_SECRET}`)
      },
    }
    const results = await runSteps([boom], ['x'], { environments: ['production'], redact })
    assert.equal(results.get('x').status, STATUS.failed)
    assert.doesNotMatch(results.get('x').summary, new RegExp(FAKE_SECRET))
  })

  it('环境步骤分别运行并合并为最严重的状态', async () => {
    const envStep = {
      id: 'e',
      scope: 'env',
      run: async (_ctx, env) => ({ status: env === 'staging' ? 'blocked' : 'ok', summary: env }),
    }
    const results = await runSteps([envStep], ['e'], { environments: ['production', 'staging'] })
    assert.equal(results.get('e').status, STATUS.blocked)
    assert.deepEqual(Object.keys(results.get('e').envs), ['production', 'staging'])
  })

  it('只作用于 production 的步骤在 --env staging 时不适用', async () => {
    const results = await runSteps([step('p', 'ok')], ['p'], { environments: ['staging'] })
    assert.equal(results.get('p').status, STATUS.na)
  })
})

describe('退出码', () => {
  const codeFor = (statuses) =>
    exitCodeFor(new Map(statuses.map((status, i) => [String(i), { status }])))
  it('0 / 1 / 3', () => {
    assert.equal(codeFor(['ok', 'done', 'planned', 'n/a']), 0)
    assert.equal(codeFor(['ok', 'blocked', 'failed']), 1)
    assert.equal(codeFor(['ok', 'blocked']), 3)
  })

  it('run 的参数错误返回 2，正常结果按状态返回', async () => {
    assert.equal((await runWith(['--only', 'x', '--skip', 'y'], makeRegistry({}))).code, 2)
    assert.equal((await runWith([], makeRegistry({ a: 'ok' }))).code, 0)
    assert.equal((await runWith([], makeRegistry({ a: 'blocked' }))).code, 3)
    assert.equal((await runWith([], makeRegistry({ a: 'blocked', b: 'failed' }))).code, 1)
  })

  it('内部步骤的 blocked / failed 不计入退出码与汇总，但照常显示原因', async () => {
    const internal = (status) => step('dns', status, { internal: true })
    const manifest = makeRegistry({}).at(-1)
    const blocked = await runWith([], [internal('blocked'), step('a', 'ok'), manifest])
    assert.equal(blocked.code, 0)
    assert.match(blocked.out, /dns（dns）：阻塞/)
    assert.match(blocked.out, /结果：已就绪 2；退出码 0/)
    assert.equal((await runWith([], [internal('failed'), step('a', 'blocked'), manifest])).code, 3)
  })

  describe('cloudflare-dns 与 gsc / bing（真实注册表，假外部系统）', () => {
    const KEYCHAIN = {
      'growth-google-oauth-client': JSON.stringify({
        installed: {
          client_id: 'cid.apps.googleusercontent.com',
          client_secret: 'GOCSPX-exit-0001',
        },
      }),
      'growth-google-refresh-token': '1//refresh-exit-0001',
      'bing-webmaster-api-key': 'bing-key-exit-0001',
    }
    const verifiedBing = {
      sites: [
        { Url: 'https://example.org/', IsVerified: true, AuthenticationCode: 'f'.repeat(32) },
      ],
      feeds: { 'https://example.org/': ['https://example.org/sitemap.xml'] },
    }

    it('cloudflare-dns 阻塞而 gsc、bing 都已就绪：退出码 0', async () => {
      const net = combineFetch(
        fakeGoogle({
          sites: [{ siteUrl: 'sc-domain:example.org', permissionLevel: 'siteOwner' }],
          sitemaps: { 'sc-domain:example.org': ['https://example.org/sitemap.xml'] },
        }),
        fakeBing(verifiedBing),
        fakeCloudflareDns(),
      )
      const result = await runProvision(['--env', 'production', '--only', 'gsc,bing'], {
        fetch: net.fetch,
        keychain: KEYCHAIN,
      })
      assert.match(result.out, /Cloudflare DNS 凭据（cloudflare-dns）：阻塞/)
      assert.match(result.out, /gsc）：已就绪/)
      assert.match(result.out, /bing）：已就绪/)
      assert.equal(result.code, 0)
    })

    it('cloudflare-dns 阻塞且 gsc 需要写 DNS：退出码 3', async () => {
      const net = combineFetch(fakeGoogle(), fakeBing(verifiedBing), fakeCloudflareDns())
      const result = await runProvision(['--env', 'production', '--only', 'gsc,bing'], {
        fetch: net.fetch,
        keychain: KEYCHAIN,
      })
      assert.match(result.out, /gsc）：阻塞，example\.org 需要 DNS 验证/)
      assert.match(result.out, /bing）：已就绪/)
      assert.equal(result.code, 3)
    })
  })

  it('头部输出项目名来源；与仓库名不一致时警告', async () => {
    const { out } = await runWith([], makeRegistry({ a: 'ok' }), {
      exec: async () => ({ code: 0, stdout: 'https://github.com/o/other-repo.git', stderr: '' }),
    })
    assert.match(out, /项目 demo（来源：GROWTH_PROJECT）/)
    assert.match(
      out,
      /警告：项目名 demo（来自 GROWTH_PROJECT）与 git origin 仓库名 other-repo 不一致/,
    )
  })

  it('输出中不含步骤读到的密钥', async () => {
    const leaky = {
      id: 'leaky',
      label: 'leaky',
      scope: 'production',
      run: async (ctx) => {
        ctx.redact.add(FAKE_SECRET)
        ctx.log(`token=${FAKE_SECRET}`)
        return {
          status: 'failed',
          summary: `HTTP 500 ${FAKE_SECRET}`,
          actions: [`use ${FAKE_SECRET}`],
        }
      },
    }
    const { code, out } = await runWith([], [leaky])
    assert.equal(code, 1)
    assert.ok(!out.includes(FAKE_SECRET))
  })
})

describe('目标推导', () => {
  it('模板形态：单站取 APP_URL 的域名', () => {
    const target = environmentTarget('production', {
      APP_URL: 'https://app.example.org/',
      PLAUSIBLE_DOMAIN: 'example.org',
    })
    assert.equal(target.appUrl, 'https://app.example.org')
    assert.deepEqual(target.hosts, ['app.example.org'])
    assert.equal(target.plausible.domain, 'example.org')
  })

  it('xuanxue 形态：多站取 PLAUSIBLE_SITES 的键并规范化', () => {
    const target = environmentTarget('production', {
      APP_URL: 'https://site-a.example.org',
      PLAUSIBLE_SITES:
        'www.Site-a.example.org=site-a.example.org, site-b.example.org:443=site-b.example.org',
      PVUV_SITES: 'site-a.example.org=west,site-b.example.org=east',
    })
    assert.deepEqual(target.hosts, ['site-a.example.org', 'site-b.example.org'])
    assert.deepEqual(target.plausible.sites, {
      'site-a.example.org': 'site-a.example.org',
      'site-b.example.org': 'site-b.example.org',
    })
    assert.deepEqual(target.pvuv.sites, {
      'site-a.example.org': 'west',
      'site-b.example.org': 'east',
    })
  })

  it('http 的 APP_URL 不影响目标推导（只由 admin-token 在发送令牌前阻塞）', () => {
    assert.equal(
      environmentTarget('staging', { APP_URL: 'http://10.0.0.5' }).appUrl,
      'http://10.0.0.5',
    )
  })

  it('localhost 不算访问域名；映射格式错误时报错', () => {
    assert.deepEqual(
      environmentTarget('production', { APP_URL: 'http://localhost:3000' }).hosts,
      [],
    )
    assert.throws(
      () => environmentTarget('production', { PLAUSIBLE_SITES: 'oops' }),
      /PLAUSIBLE_SITES/,
    )
  })

  it('从已提交的配置读取目标（夹具仓库）', async () => {
    const targets = await loadTargets({
      root: fixtureRoot({ '.template-base.json': '{ "version": "1.2.3" }\n' }),
    })
    assert.equal(targets.template, '1.2.3')
    assert.equal(targets.environments.production.appUrl, 'https://example.org')
    assert.deepEqual(targets.environments.production.hosts, ['example.org'])
    assert.equal(targets.environments.staging.appUrl, 'https://staging.example.org')
    assert.deepEqual(targets.adminMcp, { enabled: true, maxTokenDays: 30 })
    assert.equal(targets.analytics.enabled, true)
    assert.equal(targets.analytics.tool, 'plausible')
    assert.deepEqual(targets.analytics.goals, ['sign_up', 'fixture_goal'])
    assert.deepEqual(targets.analytics.props, ['source', 'locale'])
  })

  it('注入的 templateConfig 优先于 template.config.ts', async () => {
    const targets = await loadTargets({
      root: fixtureRoot(),
      templateConfig: { features: { analytics: false } },
    })
    assert.deepEqual(targets.adminMcp, { enabled: false })
    assert.equal(targets.analytics.enabled, false)
  })

  it('本仓库的配置可以读取（只核对结构，不比对具体值）', async () => {
    const targets = await loadTargets({ root: ROOT })
    // 新生成的项目不带预发，只有 production
    const hasStaging = /"staging"\s*:/.test(
      readFileSync(join(ROOT, 'apps/web/wrangler.jsonc'), 'utf8'),
    )
    assert.deepEqual(
      Object.keys(targets.environments),
      hasStaging ? ['production', 'staging'] : ['production'],
    )
    assert.ok(Array.isArray(targets.analytics.goals))
    assert.ok(!targets.analytics.goals.includes('page_view'))
    assert.ok(Array.isArray(targets.analytics.props))
  })

  it('不带预发的项目只构造 production 目标', async () => {
    const root = fixtureRoot({ 'apps/web/wrangler.jsonc': WRANGLER_WITHOUT_STAGING })
    const targets = await loadTargets({ root })
    assert.deepEqual(Object.keys(targets.environments), ['production'])
  })

  it('--app-url 只作用于指定环境', async () => {
    const targets = await loadTargets({
      root: fixtureRoot(),
      appUrl: 'https://self.example',
      appUrlEnv: 'production',
    })
    assert.equal(targets.environments.production.appUrl, 'https://self.example')
    assert.equal(targets.environments.staging.appUrl, 'https://staging.example.org')
  })
})

describe('不带预发的项目', () => {
  async function runOn(argv) {
    const root = fixtureRoot({ 'apps/web/wrangler.jsonc': WRANGLER_WITHOUT_STAGING })
    const out = []
    const err = []
    const dir = mkdtempSync(join(tmpdir(), 'growth-'))
    try {
      const code = await run([...argv, '--manifest-dir', dir], {
        root,
        registry: makeRegistry({ p: 'ok' }),
        env: { GROWTH_PROJECT: 'demo' },
        keychain: {
          read: async () => ({ ok: false, reason: 'missing', message: 'missing' }),
          write: async () => {},
        },
        exec: async () => ({ code: 1, stdout: '', stderr: '' }),
        stdout: (text) => out.push(text),
        stderr: (text) => err.push(text),
      })
      return { code, out: out.join('\n'), err: err.join('\n') }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  it('默认 --env all 只对 production 运行', async () => {
    const { code, out } = await runOn([])
    assert.equal(code, 0)
    assert.match(out, /环境 production(?!、)/)
  })

  it('显式 --env staging 报清楚的参数错误', async () => {
    const { code, err } = await runOn(['--env', 'staging'])
    assert.equal(code, 2)
    assert.match(err, /没有 env\.staging/)
  })
})

describe('--app-url 指向别的项目', () => {
  const foreignOf = (committed, appUrl) =>
    environmentTarget('production', { APP_URL: committed }, { appUrl }).foreignAppUrl

  it('已提交的 APP_URL 是公开 https 域名且与 --app-url 不同：标记并给出提示', () => {
    assert.deepEqual(foreignOf('https://app.example.org', 'https://other.example.org'), {
      appUrlHost: 'other.example.org',
      committedHost: 'app.example.org',
    })
    const target = environmentTarget(
      'production',
      { APP_URL: 'https://app.example.org' },
      { appUrl: 'https://other.example.org' },
    )
    assert.match(
      foreignAppUrlNotice(target),
      /--app-url 的域名 other\.example\.org 与本仓库 env\.production 的 APP_URL（app\.example\.org）不一致.*配置写入不适用/,
    )
  })

  it('同一域名（去 www、大小写不同）、APP_URL 为空、http、localhost 或未给 --app-url：不标记', () => {
    assert.equal(foreignOf('https://www.Example.org', 'https://example.org/path'), null)
    assert.equal(foreignOf('', 'https://self.example'), null)
    assert.equal(foreignOf(undefined, 'https://self.example'), null)
    assert.equal(foreignOf('http://localhost:3000', 'https://self.example'), null)
    assert.equal(foreignOf('https://localhost', 'https://self.example'), null)
    assert.equal(foreignOf('https://127.0.0.1:8443', 'https://self.example'), null)
    assert.equal(foreignOf('http://app.example.org', 'https://self.example'), null)
    assert.equal(foreignOf('https://app.example.org', undefined), null)
    assert.equal(foreignAppUrlNotice(environmentTarget('production', {})), undefined)
  })

  it('只作用于 --env 指定的环境', async () => {
    const targets = await loadTargets({
      root: fixtureRoot(),
      appUrl: 'https://other-project.example',
      appUrlEnv: 'staging',
    })
    assert.equal(targets.environments.staging.foreignAppUrl?.appUrlHost, 'other-project.example')
    assert.equal(targets.environments.production.foreignAppUrl, null)
  })

  /** --apply 跑 manifest：本机清单照写；返回输出与 docs/growth-sources.md 是否被写。 */
  async function applyManifest(targets, env = 'production') {
    const root = mkdtempSync(join(tmpdir(), 'growth-foreign-'))
    try {
      mkdirSync(join(root, 'docs'))
      writeFileSync(join(root, 'docs/growth-sources.md'), 'original\n')
      const out = []
      const code = await run(['--apply', '--env', env, '--project', 'demo'], {
        root,
        registry: [(await import('./steps/manifest.mjs')).manifestStep],
        targets,
        env: {},
        keychain: {},
        exec: async () => ({ code: 1, stdout: '', stderr: '' }),
        stdout: (line) => out.push(line),
        stderr: (line) => out.push(line),
      })
      return {
        code,
        out: out.join('\n'),
        doc: readFileSync(join(root, 'docs/growth-sources.md'), 'utf8'),
        manifest: existsSync(join(root, 'test-results/growth/demo.json')),
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }

  const withProduction = (vars, appUrl) => ({
    ...fakeTargets,
    environments: {
      ...fakeTargets.environments,
      production: environmentTarget('production', vars, { appUrl }),
    },
  })

  it('不一致：输出提示，manifest 不改写 docs/growth-sources.md，本机清单照写', async () => {
    const result = await applyManifest(
      withProduction({ APP_URL: 'https://app.example.org' }, 'https://other.example.org'),
    )
    assert.equal(result.code, 0)
    assert.match(
      result.out,
      /提示：--app-url 的域名 other\.example\.org 与本仓库 env\.production 的 APP_URL/,
    )
    assert.match(result.out, /--app-url 指向别的项目，不改 docs\/growth-sources\.md/)
    assert.equal(result.doc, 'original\n')
    assert.equal(result.manifest, true)
  })

  it('一致、APP_URL 为空或 localhost：行为不变，--apply 改写 docs/growth-sources.md', async () => {
    for (const [vars, appUrl] of [
      [{ APP_URL: 'https://www.example.org' }, 'https://example.org'],
      [{ APP_URL: '' }, 'https://self.example'],
      [{ APP_URL: 'http://localhost:3000' }, 'https://self.example'],
    ]) {
      const result = await applyManifest(withProduction(vars, appUrl))
      assert.equal(result.code, 0)
      assert.doesNotMatch(result.out, /提示：--app-url/)
      assert.match(result.out, /docs\/growth-sources\.md 有变化，请提交/)
      assert.match(result.doc, /growth-sources:json/)
      assert.equal(result.manifest, true)
    }
  })
})

describe('manifest：配置有未提交改动时不改写 docs/growth-sources.md', () => {
  const targets = {
    ...fakeTargets,
    environments: { production: fakeTargets.environments.production },
  }
  const gitStatus = (stdout, code = 0) => {
    const calls = []
    const exec = async (command, args) => {
      calls.push([command, args])
      return { code, stdout, stderr: '' }
    }
    return { exec, calls }
  }

  async function applyWith(options) {
    const root = mkdtempSync(join(tmpdir(), 'growth-dirty-'))
    try {
      mkdirSync(join(root, 'docs'))
      writeFileSync(join(root, 'docs/growth-sources.md'), 'original\n')
      await options.setup?.(root)
      const out = []
      const code = await run(['--apply', '--env', 'production', '--project', 'demo'], {
        root,
        registry: [(await import('./steps/manifest.mjs')).manifestStep],
        targets,
        env: {},
        keychain: {},
        exec: options.exec,
        stdout: (line) => out.push(line),
        stderr: (line) => out.push(line),
      })
      return {
        root,
        code,
        out: out.join('\n'),
        doc: readFileSync(join(root, 'docs/growth-sources.md'), 'utf8'),
        manifest: existsSync(join(root, 'test-results/growth/demo.json')),
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }

  it('wrangler.jsonc 或 template.config.ts 有未提交改动：不改写，提示是哪个文件，本机清单照写', async () => {
    for (const [stdout, file] of [
      [' M apps/web/wrangler.jsonc\n', 'apps/web/wrangler.jsonc'],
      ['M  template.config.ts\n', 'template.config.ts'],
    ]) {
      const { exec, calls } = gitStatus(stdout)
      const result = await applyWith({ exec })
      assert.equal(result.code, 0)
      assert.equal(result.doc, 'original\n')
      assert.equal(result.manifest, true)
      assert.ok(result.out.includes(`提示：${file} 有未提交改动，清单只写到本机`))
      assert.ok(result.out.includes(`${file} 有未提交改动，不改 docs/growth-sources.md`))
      // 参数以数组传给 git，路径相对仓库根
      const status = calls.find(([, args]) => args.includes('status'))
      assert.deepEqual(status, [
        'git',
        [
          '-C',
          result.root,
          'status',
          '--porcelain',
          '--',
          'apps/web/wrangler.jsonc',
          'template.config.ts',
        ],
      ])
    }
  })

  it('两个配置都干净：照常改写', async () => {
    const result = await applyWith({ exec: gitStatus('').exec })
    assert.equal(result.code, 0)
    assert.match(result.out, /docs\/growth-sources\.md 有变化，请提交/)
    assert.doesNotMatch(result.out, /未提交改动/)
    assert.match(result.doc, /growth-sources:json/)
  })

  it('git 不可用或不在 git 仓库中：照常改写并提示无法判断', async () => {
    for (const code of [127, 128]) {
      const result = await applyWith({ exec: gitStatus('', code).exec })
      assert.equal(result.code, 0)
      assert.match(result.out, /提示：无法判断 .*是否有未提交改动/)
      assert.match(result.out, /docs\/growth-sources\.md 有变化，请提交/)
      assert.match(result.doc, /growth-sources:json/)
    }
  })

  it('真实 git：已提交后临时改 wrangler.jsonc 不改写；非仓库目录照常改写', async () => {
    const git = (root, ...args) => runCommand('git', ['-C', root, ...args])
    const dirty = await applyWith({
      exec: runCommand,
      setup: async (root) => {
        mkdirSync(join(root, 'apps/web'), { recursive: true })
        writeFileSync(join(root, 'apps/web/wrangler.jsonc'), '{}\n')
        writeFileSync(join(root, 'template.config.ts'), 'export default {}\n')
        await git(root, 'init', '-q')
        await git(root, 'add', '-A')
        await git(
          root,
          '-c',
          'user.name=t',
          '-c',
          'user.email=t@example.org',
          '-c',
          'commit.gpgsign=false',
          'commit',
          '-qm',
          'init',
        )
        writeFileSync(join(root, 'apps/web/wrangler.jsonc'), '{ "temp": true }\n')
      },
    })
    assert.equal(dirty.doc, 'original\n')
    assert.match(dirty.out, /提示：apps\/web\/wrangler\.jsonc 有未提交改动/)
    assert.doesNotMatch(dirty.out, /template\.config\.ts 有未提交改动/)
    // 系统临时目录不在任何 git 仓库中：照常改写并提示
    const outside = await applyWith({ exec: runCommand })
    assert.match(outside.out, /提示：无法判断/)
    assert.match(outside.doc, /growth-sources:json/)
  })
})

describe('项目名', () => {
  const git =
    (stdout, code = 0) =>
    async () => ({ code, stdout, stderr: '' })

  it('从远端地址取仓库名', () => {
    assert.equal(repoNameFromRemote('https://github.com/o/xuanxue-saas.git\n'), 'xuanxue-saas')
    assert.equal(repoNameFromRemote('git@github.com:o/template-repo.git'), 'template-repo')
    assert.equal(repoNameFromRemote(''), undefined)
  })

  it('优先级：--project > GROWTH_PROJECT > git origin > package.json', async () => {
    const remote = git('https://github.com/o/xuanxue-saas.git')
    assert.equal(
      (
        await resolveProjectName({
          root: fixtureRoot(),
          project: 'p',
          env: { GROWTH_PROJECT: 'e' },
          run: remote,
        })
      ).name,
      'p',
    )
    assert.equal(
      (await resolveProjectName({ root: fixtureRoot(), env: { GROWTH_PROJECT: 'e' }, run: remote }))
        .name,
      'e',
    )
    assert.equal(
      (await resolveProjectName({ root: fixtureRoot(), env: {}, run: remote })).name,
      'xuanxue-saas',
    )
    assert.equal(
      (await resolveProjectName({ root: fixtureRoot(), env: {}, run: git('', 2) })).name,
      'fixture-pkg',
    )
    assert.deepEqual(
      (await resolveProjectName({ root: fixtureRoot(), env: {}, run: remote })).warnings,
      [],
    )
    const mismatch = await resolveProjectName({
      root: fixtureRoot(),
      env: { GROWTH_PROJECT: 'xuanxue' },
      run: remote,
    })
    assert.equal(mismatch.source, 'GROWTH_PROJECT')
    assert.match(mismatch.warnings[0], /与 git origin 仓库名 xuanxue-saas 不一致/)
    await assert.rejects(
      resolveProjectName({ root: fixtureRoot(), project: 'a b', env: {}, run: remote }),
      /不允许的字符/,
    )
  })
})

describe('清单', () => {
  it('计划模式写入清单目录，内容不含密钥', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'growth-manifest-'))
    try {
      const registry = [
        {
          id: 'admin-token',
          scope: 'env',
          run: async (ctx, env) => {
            ctx.redact.add(FAKE_SECRET)
            return {
              status: 'ok',
              summary: 'ok',
              manifest: {
                adminMcp: { keychain: `growth-admin-mcp-demo-${env}`, tokenPrefix: 'xat_abcdefgh' },
              },
            }
          },
        },
        (await import('./steps/manifest.mjs')).manifestStep,
      ]
      const code = await run(['--manifest-dir', dir], {
        root: fixtureRoot(),
        registry,
        targets: fakeTargets,
        env: { GROWTH_PROJECT: 'demo' },
        keychain: {},
        exec: async () => ({ code: 1, stdout: '', stderr: '' }),
        stdout: () => {},
        stderr: () => {},
      })
      assert.equal(code, 0)
      const manifest = JSON.parse(readFileSync(join(dir, 'demo.json'), 'utf8'))
      assert.equal(manifest.environments.staging.adminMcp.keychain, 'growth-admin-mcp-demo-staging')
      assert.equal(manifest.steps['admin-token'], 'ok')
      assert.ok(!readFileSync(join(dir, 'demo.md'), 'utf8').includes(FAKE_SECRET))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

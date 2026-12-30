import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { checkEnvs, parseJsonc } from '../../production/check-wrangler-envs.mjs'
import { runCommand } from '../lib/exec.mjs'
import {
  createFixtureRepo,
  FIXTURE_TEMPLATE_CONFIG,
  FIXTURE_WRANGLER,
} from '../lib/fixture-repo.mjs'
import { createRedactor } from '../lib/redact.mjs'
import { environmentTarget } from '../lib/targets.mjs'
import { run } from '../provision.mjs'
import {
  mergedSites,
  pvuvStep,
  readTemplatePvuv,
  writeTemplatePvuv,
  writeWranglerPvuv,
} from './pvuv.mjs'

const REPO = fileURLToPath(new URL('../../..', import.meta.url))
const fixtures = JSON.parse(readFileSync(new URL('./pvuv.fixtures.json', import.meta.url), 'utf8'))
const TOKEN = 'pvuv_fake_token_value_should_never_leak'
const WRANGLER = 'apps/web/wrangler.jsonc'
const TEMPLATE = 'template.config.ts'

const json = (status, body) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

/**
 * 假 pvuv API：lookup / 建站按 fixtures 中实测的形状返回（site id 为假值）。
 * overrides 可替换某个路径的响应；错误响应体故意回显令牌，用来断言输出不带响应体。
 */
function fakePvuv({ registered = {}, lookup, create } = {}) {
  const calls = []
  let created = 0
  const fetch = async (url, init = {}) => {
    const target = new URL(url)
    calls.push({
      method: init.method,
      path: target.pathname,
      domain: target.searchParams.get('domain'),
      authorization: init.headers?.authorization,
      body: init.body,
    })
    if (init.headers?.authorization !== `Bearer ${TOKEN}`)
      return json(401, { ...fixtures.badToken.body, echo: init.headers?.authorization })
    if (target.pathname === '/v1/sites/lookup') {
      if (lookup) return json(lookup.status, { ...lookup.body, echo: TOKEN })
      const domain = target.searchParams.get('domain')
      const id = registered[domain]
      const found = fixtures.lookupFound.body
      return id
        ? json(200, {
            ...found,
            domain,
            sites: [{ ...found.sites[0], site_id: id, name: domain, domains: [domain] }],
          })
        : json(200, { ...fixtures.lookupMissing.body, domain })
    }
    if (target.pathname === '/v1/sites' && init.method === 'POST') {
      if (create) return json(create.status, { ...create.body, echo: TOKEN })
      const { domain } = JSON.parse(init.body)
      created += 1
      registered[domain] = `site_new${created}`
      return json(200, { created: true })
    }
    return json(404, { error: 'not found' })
  }
  return { fetch, calls }
}

const roots = []
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

/** 夹具仓库：wrangler / template.config.ts 用夹具或传入的内容（不读本仓库的真实配置）。 */
function tempRoot({ wrangler, template } = {}) {
  const root = createFixtureRepo({ [WRANGLER]: wrangler, [TEMPLATE]: template })
  roots.push(root)
  return root
}

const snapshot = (root) =>
  [WRANGLER, TEMPLATE].map((file) => readFileSync(join(root, file), 'utf8'))

function targetsFor(root, { analytics = true } = {}) {
  const vars = parseJsonc(readFileSync(join(root, WRANGLER), 'utf8')).env.production.vars
  return {
    analytics: { enabled: analytics },
    environments: { production: environmentTarget('production', vars) },
  }
}

function context({ root, fetch, apply = false, writeConfig = false, token = TOKEN, targets }) {
  const redact = createRedactor()
  const logs = []
  return {
    root,
    project: 'demo',
    targets: targets ?? targetsFor(root),
    options: { apply, writeConfig, timezone: 'Etc/UTC' },
    environments: ['production'],
    keychain: {
      read: async (service, { envVar } = {}) =>
        token
          ? { ok: true, value: redact.add(token), source: 'keychain' }
          : {
              ok: false,
              reason: 'missing',
              message: `钥匙串中没有条目 ${service}，或设置环境变量 ${envVar}`,
            },
    },
    redact,
    fetch,
    log: (line) => logs.push(redact.apply(line)),
    logs,
  }
}

/** 单站形态：生产 APP_URL 改成给定的域名（夹具默认 example.org）。 */
function singleSiteWrangler(host = 'example.org') {
  return FIXTURE_WRANGLER.replace(
    '"APP_URL": "https://example.org"',
    `"APP_URL": "https://${host}"`,
  )
}

function assertNoLeak(...values) {
  for (const value of values) assert.ok(!JSON.stringify(value).includes(TOKEN), '输出中出现了令牌')
}

describe('pvuv 步骤', () => {
  it('域名已存在且配置一致：ok，不建站，清单含 site id', async () => {
    const root = tempRoot({
      wrangler: singleSiteWrangler().replace(
        /("production"[\s\S]*?"PVUV_SITE": ")"/,
        '$1site_xxx1"',
      ),
      template: FIXTURE_TEMPLATE_CONFIG.replace(
        /\n\}\)\n$/,
        "\n  analytics: {\n    pvuvSite: 'site_xxx1',\n    pvuvSites: '',\n  },\n})\n",
      ),
    })
    const { fetch, calls } = fakePvuv({ registered: { 'example.org': 'site_xxx1' } })
    const ctx = context({ root, fetch, apply: true })
    const result = await pvuvStep.run(ctx)
    assert.equal(result.status, 'ok', result.summary)
    assert.deepEqual(result.manifest, {
      pvuv: { sites: { 'example.org': 'site_xxx1' }, keychain: 'pvuv-provision-token' },
    })
    assert.deepEqual(
      calls.map((call) => [call.method, call.path, call.domain]),
      [['GET', '/v1/sites/lookup', 'example.org']],
    )
    assert.equal(calls[0].authorization, `Bearer ${TOKEN}`)
    assertNoLeak(result, ctx.logs)
  })

  it('已存在但配置为空：只列出将写入的文件、键和值；缺 --apply 或 --write-config 时已跟踪文件不变', async () => {
    const root = tempRoot({ wrangler: singleSiteWrangler() })
    const before = snapshot(root)
    const { fetch } = fakePvuv({ registered: { 'example.org': 'site_xxx1' } })
    for (const [apply, writeConfig, hint] of [
      [false, false, '加 --apply --write-config 自动写入'],
      [true, false, '加 --apply --write-config 自动写入'],
      // --write-config 单独使用不是参数错误：照常出计划，列出将写入的内容
      [false, true, '计划模式不写文件，加 --apply 后写入'],
    ]) {
      const result = await pvuvStep.run(context({ root, fetch, apply, writeConfig }))
      assert.equal(result.status, 'planned')
      assert.deepEqual(result.actions, [
        '将写入 apps/web/wrangler.jsonc env.production.vars.PVUV_SITES = "example.org=site_xxx1"',
        '将写入 template.config.ts analytics.pvuvSites = "example.org=site_xxx1"',
        hint,
      ])
      assertNoLeak(result)
    }
    assert.deepEqual(snapshot(root), before)
  })

  it('新建：计划模式不调用 POST；执行模式 POST 后再 lookup 取 id', async () => {
    const root = tempRoot({ wrangler: singleSiteWrangler('new.example') })
    const before = snapshot(root)
    const pvuv = fakePvuv()
    const plan = await pvuvStep.run(context({ root, fetch: pvuv.fetch }))
    assert.equal(plan.status, 'planned')
    assert.match(plan.actions[0], /在 pvuv 新建站点 new\.example（名称 demo，时区 Etc\/UTC）/)
    assert.ok(!pvuv.calls.some((call) => call.method === 'POST'))

    const ctx = context({ root, fetch: pvuv.fetch, apply: true })
    const result = await pvuvStep.run(ctx)
    assert.equal(result.status, 'done', result.summary)
    const post = pvuv.calls.find((call) => call.method === 'POST')
    assert.deepEqual(JSON.parse(post.body), {
      domain: 'new.example',
      name: 'demo',
      timezone: 'Etc/UTC',
    })
    assert.ok(!post.body.includes(TOKEN))
    assert.deepEqual(pvuv.calls.map((call) => `${call.method} ${call.path}`).slice(-2), [
      'POST /v1/sites',
      'GET /v1/sites/lookup',
    ])
    assert.deepEqual(result.manifest.pvuv.sites, { 'new.example': 'site_new1' })
    assert.match(result.actions.join('\n'), /已新建 pvuv 站点 new\.example（site_new1）/)
    assert.deepEqual(snapshot(root), before)
    assertNoLeak(result, ctx.logs)
  })

  it('令牌 403：阻塞并说明需要全站点、可建站的令牌，不回显响应体', async () => {
    const root = tempRoot({ wrangler: singleSiteWrangler('new.example') })
    for (const pvuv of [
      fakePvuv({ lookup: { status: 403, body: { error: 'forbidden' } } }),
      fakePvuv({ create: { status: 403, body: { error: 'forbidden' } } }),
    ]) {
      const result = await pvuvStep.run(context({ root, fetch: pvuv.fetch, apply: true }))
      assert.equal(result.status, 'blocked')
      assert.match(result.summary, /令牌范围不足：需要全站点、可建站的令牌/)
      assert.equal(result.missing[0].item, 'pvuv-provision-token')
      assertNoLeak(result)
    }
  })

  it('超过 100 站：失败并给出服务商错误码', async () => {
    const root = tempRoot({ wrangler: singleSiteWrangler('new.example') })
    const { fetch } = fakePvuv({ create: { status: 422, body: { error: 'site_limit_reached' } } })
    const result = await pvuvStep.run(context({ root, fetch, apply: true }))
    assert.equal(result.status, 'failed')
    assert.match(result.summary, /站点上限/)
    assert.match(result.summary, /HTTP 422，服务商错误码 site_limit_reached/)
    assertNoLeak(result)
  })

  it('令牌无效 401：失败，只有状态码与错误码', async () => {
    const root = tempRoot({ wrangler: singleSiteWrangler() })
    const { fetch } = fakePvuv()
    const result = await pvuvStep.run(context({ root, fetch, token: 'pvuv_other_token_value' }))
    assert.equal(result.status, 'failed')
    assert.equal(
      result.summary,
      '令牌无效（HTTP 401）：pvuv 查询失败：HTTP 401，服务商错误码 bad token',
    )
    assert.ok(!result.summary.includes('pvuv_other_token_value'))
  })

  it('网络错误只给错误码，不带 message', async () => {
    const root = tempRoot({ wrangler: singleSiteWrangler() })
    const fetch = async () => {
      throw Object.assign(new TypeError(`fetch failed ${TOKEN}`), {
        cause: { code: 'ECONNREFUSED' },
      })
    }
    const result = await pvuvStep.run(context({ root, fetch }))
    assert.equal(result.status, 'failed')
    assert.equal(result.summary, 'pvuv 查询失败：ECONNREFUSED')
  })

  it('域名被其他账号登记：阻塞', async () => {
    const root = tempRoot({ wrangler: singleSiteWrangler() })
    const { fetch } = fakePvuv({
      lookup: { status: 200, body: { ...fixtures.lookupMissing.body, registered_elsewhere: true } },
    })
    const result = await pvuvStep.run(context({ root, fetch, apply: true }))
    assert.equal(result.status, 'blocked')
    assert.match(result.summary, /已被其他 pvuv 账号登记/)
  })

  it('不适用、缺令牌、缺生产域名', async () => {
    const root = tempRoot({ wrangler: singleSiteWrangler() })
    const { fetch, calls } = fakePvuv()
    const off = await pvuvStep.run(
      context({ root, fetch, targets: targetsFor(root, { analytics: false }) }),
    )
    assert.equal(off.status, 'n/a')
    const missing = await pvuvStep.run(context({ root, fetch, token: '' }))
    assert.equal(missing.status, 'blocked')
    assert.equal(missing.missing[0].item, 'pvuv-provision-token')
    assert.match(missing.missing[0].how, /PVUV_PROVISION_TOKEN/)
    const noHost = await pvuvStep.run(
      context({
        root,
        fetch,
        targets: { analytics: { enabled: true }, environments: { production: { hosts: [] } } },
      }),
    )
    assert.equal(noHost.status, 'blocked')
    assert.equal(calls.length, 0)
  })
})

describe('--write-config', () => {
  const biome = join(REPO, 'node_modules/.bin/biome')

  /**
   * 写配置后对副本跑 check-wrangler-envs 与 Biome 格式检查（pnpm check 的相关部分）。
   * 检查器可能带项目自己的生产规则（衍生项目会加），夹具不必满足它们：只要求写入不引入新的问题。
   */
  function assertChecksPass(root, wranglerBefore) {
    const web = parseJsonc(readFileSync(join(root, WRANGLER), 'utf8'))
    assert.deepEqual(checkEnvs('web', web), checkEnvs('web', parseJsonc(wranglerBefore)))
    // 副本在仓库之外，Biome 需要从标准输入读取并按仓库配置格式化，结果必须与文件原文相同
    for (const file of [WRANGLER, TEMPLATE]) {
      const text = readFileSync(join(root, file), 'utf8')
      const formatted = execFileSync(biome, ['format', `--stdin-file-path=${file}`], {
        cwd: REPO,
        input: text,
        encoding: 'utf8',
      })
      assert.equal(formatted, text, `${file} 写入后不符合 Biome 格式`)
    }
  }

  it('单站：也只写 PVUV_SITES 映射（一项），不写 PVUV_SITE，保留注释，检查通过', async () => {
    const root = tempRoot({ wrangler: singleSiteWrangler() })
    const [wranglerBefore] = snapshot(root)
    const { fetch } = fakePvuv({ registered: { 'example.org': 'site_xxx1' } })
    const ctx = context({ root, fetch, apply: true, writeConfig: true })
    const result = await pvuvStep.run(ctx)
    assert.equal(result.status, 'done', result.summary)
    assert.match(ctx.logs.join('\n'), /请提交并重新部署 production/)
    const [wranglerAfter, templateAfter] = snapshot(root)
    const web = parseJsonc(wranglerAfter)
    assert.equal(web.env.production.vars.PVUV_SITE, '')
    assert.equal(web.env.production.vars.PVUV_SITES, 'example.org=site_xxx1')
    assert.equal(web.env.staging.vars.PVUV_SITES, '')
    // 只有一行变化，注释都在
    const changed = wranglerAfter
      .split('\n')
      .filter((line, i) => line !== wranglerBefore.split('\n')[i])
    assert.deepEqual(changed, ['        "PVUV_SITES": "example.org=site_xxx1",'])
    assert.deepEqual(readTemplatePvuv(templateAfter), { site: '', sites: 'example.org=site_xxx1' })
    assertChecksPass(root, wranglerBefore)
    assertNoLeak(result, ctx.logs, wranglerAfter, templateAfter)

    // 再运行一次：配置一致，不再写
    const again = await pvuvStep.run(context({ root, fetch, apply: true, writeConfig: true }))
    assert.equal(again.status, 'ok', again.summary)
    assert.deepEqual(snapshot(root), [wranglerAfter, templateAfter])
  })

  // 静态页的安全头由前置 Worker 在构建时算好，配置只写在主 Worker 一份：每种统计写入后前置都要跟着放行
  const BUILD_FRONT = new URL('../../../apps/web/scripts/build-front.ts', import.meta.url)
  it('写入后构建的前置在静态页安全头里放行对应来源，Plausible 与 Clarity 同样，没配置的不放行', {
    skip: existsSync(BUILD_FRONT) ? false : '自托管项目没有前置 Worker',
  }, async () => {
    const { bundleFront, frontSecurity } = await import(BUILD_FRONT.href)
    const root = tempRoot({ wrangler: singleSiteWrangler() })
    const policy = async (extraVars = {}, clarityProjectId = '') => {
      const { vars } = parseJsonc(snapshot(root)[0]).env.production
      const config = {
        features: { analytics: 'plausible' },
        analytics: { clarityProjectId },
        i18n: { enabled: false, locales: ['en'] },
      }
      const outfile = join(root, 'front.mjs')
      const security = frontSecurity({ ...vars, ...extraVars }, config)
      await bundleFront({ security, project: {}, version: 'v', outfile })
      const { default: front } = await import(`${pathToFileURL(outfile)}?${Math.random()}`)
      const page = new Response('<p>', { headers: { 'content-type': 'text/html' } })
      const response = await front.fetch(
        new Request('https://example.org/'),
        { ASSETS: { fetch: async () => page } },
        { waitUntil() {} },
      )
      return response.headers.get('content-security-policy-report-only')
    }
    const before = await policy()
    assert.doesNotMatch(before, /pvuv|clarity|stats/)
    const { fetch } = fakePvuv({ registered: { 'example.org': 'site_xxx1' } })
    const result = await pvuvStep.run(context({ root, fetch, apply: true, writeConfig: true }))
    assert.equal(result.status, 'done', result.summary)
    const written = await policy()
    assert.match(written, /script-src [^;]*https:\/\/www\.pvuv\.ai/)
    assert.match(written, /connect-src [^;]*https:\/\/in\.pvuv\.ai/)
    const plausible = { PLAUSIBLE_DOMAIN: 'fixture', PLAUSIBLE_HOST: 'https://stats.example.org' }
    const all = await policy(plausible, 'abc')
    for (const directive of ['script-src', 'connect-src'])
      for (const origin of ['https://stats.example.org', 'https://*.clarity.ms', '.pvuv.ai'])
        assert.ok(
          all.split('; ').some((part) => part.startsWith(directive) && part.includes(origin)),
          `${directive} 缺 ${origin}：${all}`,
        )
  })

  it('多站：只写 PVUV_SITES 映射；生产缺这两个键时只插入 PVUV_SITES', async () => {
    const wrangler = FIXTURE_WRANGLER.replace(
      /\n\s*\/\/ pvuv 的公开 site id[^\n]*\n\s*"PVUV_SITE": "",\n\s*"PVUV_SITES": "",/,
      '',
    ).replace(
      '"PLAUSIBLE_DOMAIN": "",',
      '"PLAUSIBLE_DOMAIN": "",\n        "PLAUSIBLE_SITES": "a.example=a,www.b.example=b",',
    )
    assert.ok(!/"production"[\s\S]*"PVUV_SITE"/.test(wrangler))
    const root = tempRoot({ wrangler })
    const { fetch } = fakePvuv({ registered: { 'a.example': 'site_a', 'b.example': 'site_b' } })
    const result = await pvuvStep.run(context({ root, fetch, apply: true, writeConfig: true }))
    assert.equal(result.status, 'done', result.summary)
    const [wranglerAfter, templateAfter] = snapshot(root)
    const vars = parseJsonc(wranglerAfter).env.production.vars
    assert.equal(vars.PVUV_SITES, 'a.example=site_a,b.example=site_b')
    assert.equal('PVUV_SITE' in vars, false)
    assert.deepEqual(readTemplatePvuv(templateAfter), {
      site: '',
      sites: 'a.example=site_a,b.example=site_b',
    })
    assert.doesNotMatch(templateAfter, /pvuvSite:/)
    assertChecksPass(root, wrangler)
  })

  it('多站：保留已有的 PVUV_SITE 兜底，计划与执行输出都写明保留的值', async () => {
    const wrangler = FIXTURE_WRANGLER.replace(
      /("production"[\s\S]*?"PVUV_SITE": ")"/,
      '$1site_fb"',
    ).replace(
      '"PLAUSIBLE_DOMAIN": "",',
      '"PLAUSIBLE_DOMAIN": "",\n        "PLAUSIBLE_SITES": "a.example=a,b.example=b",',
    )
    const template = FIXTURE_TEMPLATE_CONFIG.replace(
      /\n\}\)\n$/,
      "\n  analytics: {\n    pvuvSite: 'site_fb',\n  },\n})\n",
    )
    const root = tempRoot({ wrangler, template })
    const { fetch } = fakePvuv({ registered: { 'a.example': 'site_a', 'b.example': 'site_b' } })
    const plan = await pvuvStep.run(context({ root, fetch, writeConfig: true }))
    assert.equal(plan.status, 'planned')
    assert.deepEqual(plan.actions.slice(0, 2), [
      '将写入 apps/web/wrangler.jsonc env.production.vars.PVUV_SITES = "a.example=site_a,b.example=site_b"（保留已有 PVUV_SITE="site_fb"）',
      '将写入 template.config.ts analytics.pvuvSites = "a.example=site_a,b.example=site_b"（保留已有 pvuvSite="site_fb"）',
    ])
    const result = await pvuvStep.run(context({ root, fetch, apply: true, writeConfig: true }))
    assert.equal(result.status, 'done', result.summary)
    assert.match(result.actions.join('\n'), /已写入 .*（保留已有 PVUV_SITE="site_fb"）/)
    const [wranglerAfter, templateAfter] = snapshot(root)
    const vars = parseJsonc(wranglerAfter).env.production.vars
    assert.equal(vars.PVUV_SITE, 'site_fb')
    assert.equal(vars.PVUV_SITES, 'a.example=site_a,b.example=site_b')
    assert.deepEqual(readTemplatePvuv(templateAfter), {
      site: 'site_fb',
      sites: 'a.example=site_a,b.example=site_b',
    })
    assertChecksPass(root, wrangler)
  })

  it('单站：在已有映射上合并，其他域名的项保留，本域名指错时改正；已有映射格式错误时阻塞不写', async () => {
    const withSites = (sites) =>
      singleSiteWrangler().replace(/("production"[\s\S]*?"PVUV_SITES": ")"/, `$1${sites}"`)
    const { fetch } = fakePvuv({ registered: { 'example.org': 'site_xxx1' } })

    for (const [existing, expected] of [
      ['other.example=site_o', 'other.example=site_o,example.org=site_xxx1'],
      ['example.org=site_wrong,other.example=site_o', 'example.org=site_xxx1,other.example=site_o'],
    ]) {
      const root = tempRoot({ wrangler: withSites(existing) })
      const result = await pvuvStep.run(context({ root, fetch, apply: true, writeConfig: true }))
      assert.equal(result.status, 'done', result.summary)
      assert.equal(
        result.actions[0],
        `已写入 apps/web/wrangler.jsonc env.production.vars.PVUV_SITES = "${expected}"`,
      )
      const vars = parseJsonc(snapshot(root)[0]).env.production.vars
      assert.deepEqual([vars.PVUV_SITE, vars.PVUV_SITES], ['', expected])
      assertChecksPass(root, withSites(existing))
    }

    // wrangler 中格式错误的映射在读取目标时就报参数错误；template.config.ts 的格式错误由本步骤阻塞
    const broken = tempRoot({
      wrangler: singleSiteWrangler(),
      template: FIXTURE_TEMPLATE_CONFIG.replace(
        /\n\}\)\n$/,
        "\n  analytics: {\n    pvuvSites: 'example.org',\n  },\n})\n",
      ),
    })
    const before = snapshot(broken)
    const blocked = await pvuvStep.run(
      context({ root: broken, fetch, apply: true, writeConfig: true }),
    )
    assert.equal(blocked.status, 'blocked')
    assert.match(blocked.missing[0].how, /template\.config\.ts analytics\.pvuvSites 格式错误/)
    assert.deepEqual(snapshot(broken), before)
  })

  it('还有域名没有 site 时计划模式不写配置', async () => {
    const root = tempRoot({ wrangler: singleSiteWrangler('new.example') })
    const before = snapshot(root)
    const { fetch } = fakePvuv()
    const result = await pvuvStep.run(context({ root, fetch, writeConfig: true }))
    assert.equal(result.status, 'planned')
    assert.match(result.actions.join('\n'), /加 --apply --write-config/)
    assert.deepEqual(snapshot(root), before)
  })
})

describe('--app-url 指向别的项目', () => {
  /** 本仓库 production 的 APP_URL 为 example.org，--app-url 给另一个（或同一个）域名。 */
  function appUrlTargets(root, appUrl) {
    const vars = parseJsonc(readFileSync(join(root, WRANGLER), 'utf8')).env.production.vars
    return {
      analytics: { enabled: true },
      environments: { production: environmentTarget('production', vars, { appUrl }) },
    }
  }

  it('不一致且给了 --write-config：阻塞，不调用 pvuv、不写任何文件（计划与执行模式）', async () => {
    const root = tempRoot({ wrangler: singleSiteWrangler() })
    const before = snapshot(root)
    const targets = appUrlTargets(root, 'https://other.example')
    for (const apply of [false, true]) {
      const pvuv = fakePvuv({ registered: { 'other.example': 'site_other' } })
      const result = await pvuvStep.run(
        context({ root, fetch: pvuv.fetch, apply, writeConfig: true, targets }),
      )
      assert.equal(result.status, 'blocked')
      assert.match(result.missing[0].how, /--app-url 的域名 other\.example 与本仓库/)
      assert.equal(pvuv.calls.length, 0)
      assertNoLeak(result)
    }
    assert.deepEqual(snapshot(root), before)
  })

  it('不一致、未给 --write-config：只查 site id，给出提示，不建议写入本仓库配置', async () => {
    const root = tempRoot({ wrangler: singleSiteWrangler() })
    const before = snapshot(root)
    const targets = appUrlTargets(root, 'https://other.example')
    const { fetch } = fakePvuv({ registered: { 'other.example': 'site_other' } })
    const result = await pvuvStep.run(context({ root, fetch, apply: true, targets }))
    assert.equal(result.status, 'ok', result.summary)
    assert.match(result.summary, /other\.example=site_other；--app-url 指向别的项目/)
    assert.equal(result.actions.length, 1)
    assert.match(result.actions[0], /配置写入不适用/)
    assert.ok(!result.actions.some((action) => action.includes('将写入')))
    assert.deepEqual(result.manifest.pvuv.sites, { 'other.example': 'site_other' })

    // 还没有 site 时，计划里不再建议「建站后写入配置」
    const plan = await pvuvStep.run(context({ root, fetch: fakePvuv().fetch, targets }))
    assert.equal(plan.status, 'planned')
    assert.ok(!plan.actions.some((action) => action.includes('--write-config 自动写入')))
    assert.match(plan.actions.at(-1), /配置写入不适用/)
    assert.deepEqual(snapshot(root), before)
  })

  it('一致或 APP_URL 为 localhost：行为不变，--apply --write-config 照常写配置', async () => {
    for (const [wrangler, appUrl, host] of [
      [singleSiteWrangler(), 'https://www.example.org', 'example.org'],
      [
        singleSiteWrangler('localhost:3000').replace('https://localhost', 'http://localhost'),
        'https://self.example',
        'self.example',
      ],
    ]) {
      const root = tempRoot({ wrangler })
      const targets = appUrlTargets(root, appUrl)
      assert.equal(targets.environments.production.foreignAppUrl, null)
      const { fetch } = fakePvuv({ registered: { [host]: 'site_xxx1' } })
      const result = await pvuvStep.run(
        context({ root, fetch, apply: true, writeConfig: true, targets }),
      )
      assert.equal(result.status, 'done', result.summary)
      const web = parseJsonc(readFileSync(join(root, WRANGLER), 'utf8'))
      assert.equal(web.env.production.vars.PVUV_SITES, `${host}=site_xxx1`)
    }
  })
})

describe('配置改写函数', () => {
  it('mergedSites：单站也写成映射，保留其他域名，格式错误时报错', () => {
    assert.deepEqual(mergedSites('', ['a.example'], { 'a.example': 'x' }), {
      value: 'a.example=x',
    })
    assert.deepEqual(
      mergedSites('c.example=z,a.example=old', ['a.example', 'b.example'], {
        'a.example': 'x',
        'b.example': 'y',
      }),
      { value: 'c.example=z,a.example=x,b.example=y' },
    )
    assert.ok(mergedSites('bad', ['a.example'], { 'a.example': 'x' }).error)
  })

  it('template.config.ts 只在顶层 analytics 段内匹配：注释、字符串与其他段的同名写法不被读取或改写', () => {
    const text = [
      'export default defineTemplateConfig({',
      "  // 示例：analytics: { pvuvSite: 'example', pvuvSites: 'a.example=x' }",
      '  app: { note: "pvuvSites: \'not-config\'" },',
      '  analytics: {',
      "    // pvuvSites: 'commented-out',",
      "    pvuvSite: 'real',",
      '  },',
      '})',
      '',
    ].join('\n')
    assert.deepEqual(readTemplatePvuv(text), { site: 'real', sites: '' })
    const next = writeTemplatePvuv(text, { pvuvSites: 'a.example=site_a' })
    assert.deepEqual(readTemplatePvuv(next), { site: 'real', sites: 'a.example=site_a' })
    // 段外与段内注释原样保留，只多出一行
    assert.deepEqual(
      next.split('\n').filter((line) => !text.split('\n').includes(line)),
      ["    pvuvSites: 'a.example=site_a',"],
    )
    // 没有顶层 analytics 段时，注释里的写法不算，读到空值
    const commentOnly =
      "export default defineTemplateConfig({\n  // analytics: {\n  //   pvuvSites: 'x',\n})\n"
    assert.deepEqual(readTemplatePvuv(commentOnly), { site: '', sites: '' })
    assert.match(
      writeTemplatePvuv(commentOnly, { pvuvSites: 'a.example=s' }),
      /\/\/ {3}pvuvSites: 'x',\n {2}analytics: \{\n {4}pvuvSites: 'a\.example=s',/,
    )
  })

  it('writeTemplatePvuv：已有键替换，已有 analytics 段时插在段首', () => {
    const existing =
      "export default defineTemplateConfig({\n  analytics: {\n    pvuvSite: 'old',\n    pvuvSites: '',\n  },\n})\n"
    assert.equal(
      writeTemplatePvuv(existing, { pvuvSite: 'new', pvuvSites: '' }),
      existing.replace('old', 'new'),
    )
    const block =
      "export default defineTemplateConfig({\n  analytics: {\n    cloudflareToken: 't',\n  },\n})\n"
    assert.equal(
      writeTemplatePvuv(block, { pvuvSite: 'x', pvuvSites: '' }),
      "export default defineTemplateConfig({\n  analytics: {\n    pvuvSite: 'x',\n    pvuvSites: '',\n    cloudflareToken: 't',\n  },\n})\n",
    )
    // features.analytics 不是 analytics 段
    const features =
      "export default defineTemplateConfig({\n  features: {\n    analytics: 'plausible',\n  },\n})\n"
    assert.match(
      writeTemplatePvuv(features, { pvuvSite: 'x', pvuvSites: '' }),
      /\n {2}analytics: \{\n {4}pvuvSite: 'x',/,
    )
    assert.throws(() => writeTemplatePvuv('export const x = 1\n', { pvuvSite: 'x', pvuvSites: '' }))
    // 只改传入的键，另一个保持原值
    assert.equal(
      writeTemplatePvuv(existing.replace("pvuvSites: ''", "pvuvSites: 'a.example=y'"), {
        pvuvSite: 'z',
      }),
      existing.replace('old', 'z').replace("pvuvSites: ''", "pvuvSites: 'a.example=y'"),
    )
  })

  it('writeWranglerPvuv：没有 env.production 时报错，不改其他环境', () => {
    assert.throws(() =>
      writeWranglerPvuv('{ "env": { "staging": { "vars": {} } } }', { PVUV_SITE: 'x' }),
    )
    const text =
      '{\n  "env": {\n    "staging": { "vars": { "PVUV_SITE": "s" } },\n    "production": {\n      // 注释 "PVUV_SITE"\n      "vars": {\n        "A": "1"\n      }\n    }\n  }\n}\n'
    const next = writeWranglerPvuv(text, { PVUV_SITE: 'p', PVUV_SITES: '' })
    const parsed = parseJsonc(next)
    assert.equal(parsed.env.staging.vars.PVUV_SITE, 's')
    assert.deepEqual(parsed.env.production.vars, { A: '1', PVUV_SITE: 'p', PVUV_SITES: '' })
    assert.match(next, /\/\/ 注释 "PVUV_SITE"/)
  })
})

describe('经总命令运行 --only pvuv', () => {
  it('输出与清单中不含假令牌，不加 --write-config 时已跟踪文件不变', async () => {
    const root = tempRoot({ wrangler: singleSiteWrangler() })
    const before = snapshot(root)
    const { fetch } = fakePvuv({ registered: { 'example.org': 'site_xxx1' } })
    const out = []
    const code = await run(['--only', 'pvuv', '--project', 'demo', '--env', 'production'], {
      root,
      env: { PVUV_PROVISION_TOKEN: TOKEN },
      fetch,
      exec: async () => ({ code: 1, stdout: '', stderr: '' }),
      targets: { ...targetsFor(root), template: null, adminMcp: { enabled: false } },
      stdout: (line) => out.push(line),
      stderr: (line) => out.push(line),
    })
    assert.equal(code, 0)
    const text = out.join('\n')
    assert.match(text, /pvuv 站点（pvuv）：待执行/)
    assert.match(text, /example\.org/)
    assert.ok(!text.includes(TOKEN))
    const manifest = readFileSync(join(root, 'test-results/growth/demo.json'), 'utf8')
    assert.ok(!manifest.includes(TOKEN))
    assert.equal(
      JSON.parse(manifest).environments.production.pvuv.sites['example.org'],
      'site_xxx1',
    )
    assert.deepEqual(snapshot(root), before)
  })
})

describe('经总命令运行 --apply：manifest 只认运行前就有的配置改动', () => {
  /** 临时副本建成 git 仓库并提交，模拟干净的工作区；docs/growth-sources.md 先放占位内容。 */
  function committedRoot() {
    const root = tempRoot({ wrangler: singleSiteWrangler() })
    mkdirSync(join(root, 'docs'))
    writeFileSync(join(root, 'docs/growth-sources.md'), 'original\n')
    const git = (...args) => execFileSync('git', ['-C', root, ...args], { stdio: 'ignore' })
    git('init', '-q')
    git('add', '-A')
    git(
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
    return root
  }

  /** 只放行 git（查工作区状态），其他子进程（钥匙串等）一律按失败返回，不碰真实钥匙串。 */
  const exec = async (command, args) =>
    command === 'git' ? runCommand(command, args) : { code: 1, stdout: '', stderr: '' }

  async function provision(root, argv) {
    const { fetch } = fakePvuv({ registered: { 'example.org': 'site_xxx1' } })
    const out = []
    const code = await run(
      ['--apply', ...argv, '--only', 'pvuv', '--project', 'demo', '--env', 'production'],
      {
        root,
        env: { PVUV_PROVISION_TOKEN: TOKEN },
        fetch,
        exec,
        targets: { ...targetsFor(root), template: null, adminMcp: { enabled: false } },
        stdout: (line) => out.push(line),
        stderr: (line) => out.push(line),
      },
    )
    const text = out.join('\n')
    assert.ok(!text.includes(TOKEN))
    return { code, out: text, doc: readFileSync(join(root, 'docs/growth-sources.md'), 'utf8') }
  }

  it('运行前干净、pvuv 本次 --write-config 写了配置：仍更新 docs/growth-sources.md', async () => {
    const root = committedRoot()
    const result = await provision(root, ['--write-config'])
    assert.equal(result.code, 0, result.out)
    assert.match(result.out, /pvuv：已把公开 site id 写入 apps\/web\/wrangler\.jsonc/)
    assert.doesNotMatch(result.out, /有未提交改动/)
    assert.match(result.out, /docs\/growth-sources\.md 有变化，请提交/)
    assert.match(result.doc, /growth-sources:json/)
  })

  it('运行前就有改动（未给 --write-config）：不更新文档并提示该文件', async () => {
    const root = committedRoot()
    writeFileSync(join(root, WRANGLER), `${readFileSync(join(root, WRANGLER), 'utf8')}\n`)
    const result = await provision(root, [])
    assert.equal(result.code, 0, result.out)
    assert.match(result.out, /提示：apps\/web\/wrangler\.jsonc 有未提交改动/)
    assert.equal(result.doc, 'original\n')
  })

  it('运行前有改动且 pvuv 本次也写了配置：不更新文档，只提示运行前就有改动的文件', async () => {
    const root = committedRoot()
    writeFileSync(join(root, TEMPLATE), `// 临时\n${readFileSync(join(root, TEMPLATE), 'utf8')}`)
    const result = await provision(root, ['--write-config'])
    assert.equal(result.code, 0, result.out)
    assert.match(result.out, /pvuv：已把公开 site id 写入 apps\/web\/wrangler\.jsonc/)
    assert.match(result.out, /提示：template\.config\.ts 有未提交改动，清单只写到本机/)
    assert.doesNotMatch(result.out, /wrangler\.jsonc 有未提交改动/)
    assert.equal(result.doc, 'original\n')
  })
})

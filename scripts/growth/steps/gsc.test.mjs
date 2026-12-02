import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  assertNoSecrets,
  combineFetch,
  fakeCloudflareDns,
  fakeGoogle,
  runProvision,
  ZONE_ID,
} from './cloudflare-dns.fakes.mjs'
import { ownedDomainFor } from './gsc.mjs'

const CF_TOKEN = 'cf-api-token-secret-0001'
const CLIENT_SECRET = 'GOCSPX-fake-client-secret-0001'
const REFRESH = '1//fake-refresh-token-0001'
const CLIENT_JSON = JSON.stringify({
  installed: {
    client_id: '123-fake.apps.googleusercontent.com',
    client_secret: CLIENT_SECRET,
    redirect_uris: ['http://localhost'],
  },
})
const KEYCHAIN = {
  'cloudflare-api-token': CF_TOKEN,
  'growth-google-oauth-client': CLIENT_JSON,
  'growth-google-refresh-token': REFRESH,
}

function setup({ google = {}, cloudflare = {} } = {}) {
  const fakeG = fakeGoogle(google)
  const fakeCf = fakeCloudflareDns(cloudflare)
  const net = combineFetch(fakeG, fakeCf)
  return { google: fakeG, cloudflare: fakeCf, net }
}

const secrets = (google) => [CF_TOKEN, CLIENT_SECRET, REFRESH, google.accessToken]
const ops = (google) => google.calls.map((call) => call.op).filter((op) => !op.startsWith('token:'))

describe('gsc 步骤（add-growth-autoprovision 4.3）', () => {
  it('资源已存在且主人是 owner、站点地图已提交：ok，不需要 DNS，也不调用 getToken', async () => {
    const env = setup({
      google: {
        sites: [{ siteUrl: 'sc-domain:example.com', permissionLevel: 'siteOwner' }],
        sitemaps: { 'sc-domain:example.com': ['https://example.com/sitemap.xml'] },
      },
    })
    // 没有 Cloudflare 令牌：cloudflare-dns 阻塞，但已验证的站点不受影响
    const { 'cloudflare-api-token': _, ...withoutCf } = KEYCHAIN
    const result = await runProvision(['--env', 'production', '--only', 'gsc', '--apply'], {
      fetch: env.net.fetch,
      keychain: withoutCf,
    })
    assert.match(result.out, /Google Search Console（gsc）：已就绪/)
    assert.deepEqual(ops(env.google), ['sites.list', 'sitemaps.list:sc-domain:example.com'])
    assert.equal(env.cloudflare.calls.length, 0)
    assert.deepEqual(result.manifest.environments.production.gsc, {
      resources: ['sc-domain:example.com'],
      sitemaps: ['https://example.com/sitemap.xml'],
      keychain: 'growth-google-refresh-token',
    })
    assertNoSecrets(assert, result, secrets(env.google))
  })

  it('资源已存在但缺站点地图：计划列出，执行时提交', async () => {
    const google = {
      sites: [{ siteUrl: 'sc-domain:example.com', permissionLevel: 'siteOwner' }],
    }
    const plan = setup({ google })
    const planned = await runProvision(['--env', 'production', '--only', 'gsc'], {
      fetch: plan.net.fetch,
      keychain: KEYCHAIN,
    })
    assert.match(planned.out, /gsc）：待执行/)
    assert.match(planned.out, /提交站点地图 https:\/\/example\.com\/sitemap\.xml/)
    assert.ok(!ops(plan.google).some((op) => op.startsWith('sitemaps.submit')))

    const apply = setup({ google })
    const done = await runProvision(['--env', 'production', '--only', 'gsc', '--apply'], {
      fetch: apply.net.fetch,
      keychain: KEYCHAIN,
    })
    assert.match(done.out, /gsc）：已执行/)
    assert.deepEqual(
      ops(apply.google).at(-1),
      'sitemaps.submit:sc-domain:example.com:https://example.com/sitemap.xml',
    )
    assertNoSecrets(assert, done, secrets(apply.google))
  })

  it('新建：同一 zone 下两个访问域名只建一个资源，按顺序 zone → getToken → TXT → DoH → insert → add → submit', async () => {
    const env = setup({
      cloudflare: { zones: [{ id: ZONE_ID, name: 'example.com', status: 'active' }] },
    })
    const result = await runProvision(['--env', 'production', '--only', 'gsc', '--apply'], {
      fetch: env.net.fetch,
      keychain: KEYCHAIN,
      hosts: ['example.com', 'app.example.com'],
    })
    assert.match(result.out, /gsc）：已执行/)
    const timeline = env.net.all
      .map((call) => {
        const url = new URL(call.url)
        if (url.hostname === 'api.cloudflare.com')
          return `cf:${call.method} ${url.pathname.replace(/^\/client\/v4/, '').replace(ZONE_ID, 'Z')}`
        if (url.hostname === 'cloudflare-dns.com') return `doh:${url.searchParams.get('type')}`
        if (url.hostname === 'oauth2.googleapis.com') return 'oauth'
        return `google:${call.method} ${decodeURIComponent(url.pathname)}`
      })
      .filter((item, index, all) => item !== all[index - 1])
    assert.deepEqual(timeline, [
      'cf:GET /user/tokens/verify',
      'oauth',
      'google:GET /webmasters/v3/sites',
      'cf:GET /zones',
      'google:POST /siteVerification/v1/token',
      'cf:GET /zones/Z/dns_records',
      'cf:POST /zones/Z/dns_records',
      'doh:TXT',
      'google:POST /siteVerification/v1/webResource',
      'google:PUT /webmasters/v3/sites/sc-domain:example.com',
      'google:PUT /webmasters/v3/sites/sc-domain:example.com/sitemaps/https://example.com/sitemap.xml',
      'google:PUT /webmasters/v3/sites/sc-domain:example.com/sitemaps/https://app.example.com/sitemap.xml',
    ])
    assert.equal(ops(env.google).filter((op) => op.startsWith('insert')).length, 1)
    assert.equal(ops(env.google).filter((op) => op.startsWith('sites.add')).length, 1)
    const txt = env.cloudflare.calls.find((call) => call.method === 'POST')
    assert.deepEqual(txt.body, {
      type: 'TXT',
      name: 'example.com',
      content: `"${env.google.verificationToken}"`,
      ttl: 1,
    })
    // 整个步骤不对 Cloudflare 发出 PUT / PATCH / DELETE
    assert.ok(env.cloudflare.calls.every((call) => ['GET', 'POST'].includes(call.method)))
    assert.deepEqual(result.manifest.environments.production.gsc.resources, [
      'sc-domain:example.com',
    ])
    assert.equal(result.manifest.environments.production.gsc.sitemaps.length, 2)
    assertNoSecrets(assert, result, secrets(env.google))

    // 再次运行：资源已存在，站点地图已提交，不再写 DNS
    const again = await runProvision(['--env', 'production', '--only', 'gsc', '--apply'], {
      fetch: env.net.fetch,
      keychain: KEYCHAIN,
      hosts: ['example.com', 'app.example.com'],
    })
    assert.match(again.out, /gsc）：已就绪/)
    assert.equal(env.cloudflare.calls.filter((call) => call.method === 'POST').length, 1)
  })

  it('新建的计划模式只读：不调用 getToken、不写 DNS', async () => {
    const env = setup()
    const result = await runProvision(['--env', 'production', '--only', 'gsc'], {
      fetch: env.net.fetch,
      keychain: KEYCHAIN,
    })
    assert.match(result.out, /gsc）：待执行，sc-domain:example\.com 待验证/)
    assert.match(result.out, /新增 Google 验证 TXT 记录/)
    assert.deepEqual(ops(env.google), ['sites.list'])
    assert.ok(env.cloudflare.calls.every((call) => call.method === 'GET'))
  })

  it('TXT 已有同值时不重复创建', async () => {
    const env = setup({
      cloudflare: {
        records: [
          {
            id: 'r0',
            zone_id: ZONE_ID,
            type: 'TXT',
            name: 'example.com',
            content: '"google-site-verification=fake-verification-value"',
          },
        ],
      },
    })
    const result = await runProvision(['--env', 'production', '--only', 'gsc', '--apply'], {
      fetch: env.net.fetch,
      keychain: KEYCHAIN,
    })
    assert.match(result.out, /已有同值 TXT 验证记录/)
    assert.equal(env.cloudflare.calls.filter((call) => call.method === 'POST').length, 0)
  })

  it('刷新令牌失效（invalid_grant）：阻塞并提示重新 login', async () => {
    const env = setup({ google: { refreshError: 'invalid_grant' } })
    const result = await runProvision(['--env', 'production', '--only', 'gsc'], {
      fetch: env.net.fetch,
      keychain: KEYCHAIN,
    })
    assert.match(result.out, /gsc）：阻塞，Google 刷新令牌已失效/)
    assert.match(result.out, /pnpm growth:provision login google/)
    assert.equal(result.code, 3)
    assertNoSecrets(assert, result, secrets(env.google))
  })

  it('缺客户端或刷新令牌：阻塞并列出条目名', async () => {
    const env = setup()
    const result = await runProvision(['--env', 'production', '--only', 'gsc'], {
      fetch: env.net.fetch,
      keychain: { 'cloudflare-api-token': CF_TOKEN },
    })
    assert.match(result.out, /缺少 growth-google-oauth-client/)
    assert.match(result.out, /缺少 growth-google-refresh-token/)
    assert.equal(env.google.calls.length, 0)
  })

  it('需要写 DNS 但 Cloudflare 凭据不可用：该域名阻塞', async () => {
    const env = setup()
    const { 'cloudflare-api-token': _, ...withoutCf } = KEYCHAIN
    const result = await runProvision(['--env', 'production', '--only', 'gsc'], {
      fetch: env.net.fetch,
      keychain: withoutCf,
    })
    assert.match(result.out, /gsc）：阻塞，example\.com 需要 DNS 验证/)
    assert.match(result.out, /缺少 cloudflare-api-token/)
  })

  it('DNS 不在 Cloudflare：阻塞并给出需要手工添加的记录值', async () => {
    const env = setup({ cloudflare: { zones: [] } })
    const result = await runProvision(['--env', 'production', '--only', 'gsc'], {
      fetch: env.net.fetch,
      keychain: KEYCHAIN,
    })
    assert.match(result.out, /DNS 不在 Cloudflare/)
    assert.match(
      result.out,
      /TXT 记录：名称 example\.com，值 google-site-verification=fake-verification-value/,
    )
    assert.ok(env.cloudflare.calls.every((call) => call.method === 'GET'))
  })

  it('Google API 错误只保留状态码与 reason', async () => {
    const env = setup({ google: { insertStatus: 400 } })
    const result = await runProvision(['--env', 'production', '--only', 'gsc', '--apply'], {
      fetch: env.net.fetch,
      keychain: KEYCHAIN,
    })
    assert.match(result.out, /siteVerification\.webResource\.insert 失败：HTTP 400（badRequest）/)
    assert.match(result.out, /TXT 记录（如有）保留/)
    assert.ok(!result.out.includes('echo'))
    assert.equal(result.code, 1)
  })

  it('Cloudflare 令牌校验失败（不是缺失）且需要写 DNS：该域名报失败，退出码 1', async () => {
    const env = setup({ cloudflare: { deny: { 'token:verify': 401 } } })
    const result = await runProvision(['--env', 'production', '--only', 'gsc'], {
      fetch: env.net.fetch,
      keychain: KEYCHAIN,
    })
    assert.match(
      result.out,
      /gsc）：失败，example\.com 需要写 DNS 验证记录，但 Cloudflare 凭据校验失败/,
    )
    assert.equal(result.code, 1)
  })

  it('zone 未激活：阻塞并说明原因，不写 TXT、不等 DoH', async () => {
    const env = setup({
      cloudflare: { zones: [{ id: ZONE_ID, name: 'example.com', status: 'pending' }] },
    })
    const result = await runProvision(['--env', 'production', '--only', 'gsc', '--apply'], {
      fetch: env.net.fetch,
      keychain: KEYCHAIN,
    })
    assert.match(
      result.out,
      /gsc）：阻塞，example\.com 所在的 Cloudflare zone example\.com 状态为 pending/,
    )
    assert.equal(result.code, 3)
    assert.ok(env.cloudflare.calls.every((call) => call.method === 'GET' && call.service !== 'doh'))
    assert.ok(!ops(env.google).some((op) => /getToken|insert|sites\.add/.test(op)))
  })

  it('Google、Cloudflare 与 DoH 的请求都不跟随重定向', async () => {
    const env = setup()
    await runProvision(['--env', 'production', '--only', 'gsc', '--apply'], {
      fetch: env.net.fetch,
      keychain: KEYCHAIN,
    })
    const hosts = new Set(env.net.all.map((call) => call.host))
    for (const host of [
      'oauth2.googleapis.com',
      'www.googleapis.com',
      'api.cloudflare.com',
      'cloudflare-dns.com',
    ])
      assert.ok(hosts.has(host), host)
    assert.ok(env.net.all.every((call) => call.redirect === 'error'))
  })

  it('--env staging 时不适用，不访问任何外部系统', async () => {
    const env = setup()
    const result = await runProvision(['--env', 'staging', '--only', 'gsc'], {
      fetch: env.net.fetch,
      keychain: KEYCHAIN,
    })
    assert.match(result.out, /gsc）：不适用/)
    assert.equal(env.net.all.length, 0)
  })

  it('ownedDomainFor 取覆盖该域名的最长 siteOwner 资源', () => {
    const entries = [
      { siteUrl: 'sc-domain:example.com', permissionLevel: 'siteOwner' },
      { siteUrl: 'sc-domain:shop.example.com', permissionLevel: 'siteOwner' },
      { siteUrl: 'sc-domain:other.com', permissionLevel: 'siteFullUser' },
      { siteUrl: 'https://example.org/', permissionLevel: 'siteOwner' },
    ]
    assert.equal(ownedDomainFor('a.shop.example.com', entries), 'shop.example.com')
    assert.equal(ownedDomainFor('example.com', entries), 'example.com')
    assert.equal(ownedDomainFor('notexample.com', entries), undefined)
    assert.equal(ownedDomainFor('other.com', entries), undefined)
    assert.equal(ownedDomainFor('example.org', entries), undefined)
  })
})

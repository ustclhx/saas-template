import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  assertNoSecrets,
  combineFetch,
  fakeBing,
  fakeCloudflareDns,
  runProvision,
  ZONE_ID,
} from './cloudflare-dns.fakes.mjs'

const CF_TOKEN = 'cf-api-token-secret-0002'
const BING_KEY = 'bing+key/secret=0002abcdef'
const KEYCHAIN = { 'cloudflare-api-token': CF_TOKEN, 'bing-webmaster-api-key': BING_KEY }
const CODE = 'f'.repeat(32)

const verifiedSite = (host) => ({
  __type: 'Site:#Microsoft.Bing.Webmaster.Api',
  Url: `https://${host}/`,
  IsVerified: true,
  AuthenticationCode: CODE,
  DnsVerificationCode: `${CODE}.${host}`,
})

function setup({ bing = {}, cloudflare = {} } = {}) {
  const fakeB = fakeBing(bing)
  const fakeCf = fakeCloudflareDns(cloudflare)
  return { bing: fakeB, cloudflare: fakeCf, net: combineFetch(fakeB, fakeCf) }
}

const methods = (bing) => bing.calls.map((call) => call.method)
const secrets = (bing) => [CF_TOKEN, BING_KEY, CODE, bing.code, `${bing.code}.example.com`]

describe('bing 步骤（add-growth-autoprovision 4.4）', () => {
  it('已验证且站点地图已提交：ok，只读', async () => {
    const env = setup({
      bing: {
        sites: [verifiedSite('example.com')],
        feeds: { 'https://example.com/': ['https://example.com/sitemap.xml'] },
      },
    })
    const result = await runProvision(['--env', 'production', '--only', 'bing', '--apply'], {
      fetch: env.net.fetch,
      keychain: KEYCHAIN,
    })
    assert.match(result.out, /Bing Webmaster（bing）：已就绪/)
    assert.deepEqual(methods(env.bing), ['GetUserSites', 'GetFeeds'])
    assert.ok(env.bing.calls.every((call) => call.key === BING_KEY))
    assert.deepEqual(result.manifest.environments.production.bing, {
      sites: ['https://example.com/'],
      keychain: 'bing-webmaster-api-key',
    })
    assertNoSecrets(assert, result, secrets(env.bing))
  })

  it('已验证但缺站点地图：计划列出 SubmitFeed，执行时提交', async () => {
    const bing = { sites: [verifiedSite('example.com')] }
    const plan = setup({ bing })
    const planned = await runProvision(['--env', 'production', '--only', 'bing'], {
      fetch: plan.net.fetch,
      keychain: KEYCHAIN,
    })
    assert.match(planned.out, /bing）：待执行，example\.com 已验证，缺站点地图/)
    assert.deepEqual(methods(plan.bing), ['GetUserSites', 'GetFeeds'])

    const apply = setup({ bing })
    const done = await runProvision(['--env', 'production', '--only', 'bing', '--apply'], {
      fetch: apply.net.fetch,
      keychain: KEYCHAIN,
    })
    assert.match(done.out, /bing）：已执行/)
    assert.deepEqual(methods(apply.bing), ['GetUserSites', 'GetFeeds', 'SubmitFeed'])
    assert.deepEqual(apply.bing.calls.at(-1).body, {
      siteUrl: 'https://example.com/',
      feedUrl: 'https://example.com/sitemap.xml',
    })
    assertNoSecrets(assert, done, secrets(apply.bing))
  })

  it('新站：AddSite → GetUserSites → CNAME → DoH → VerifySite → SubmitFeed，验证码不出现在输出中', async () => {
    const env = setup()
    const result = await runProvision(['--env', 'production', '--only', 'bing', '--apply'], {
      fetch: env.net.fetch,
      keychain: KEYCHAIN,
    })
    assert.match(result.out, /bing）：已执行，example\.com 已验证并提交站点地图/)
    const timeline = env.net.all
      .map((call) => {
        const url = new URL(call.url)
        if (url.hostname === 'ssl.bing.com') return `bing:${url.pathname.split('/').pop()}`
        if (url.hostname === 'cloudflare-dns.com') return `doh:${url.searchParams.get('type')}`
        return `cf:${call.method} ${url.pathname.replace(/^\/client\/v4/, '').replace(ZONE_ID, 'Z')}`
      })
      .filter((item, index, all) => item !== all[index - 1])
    assert.deepEqual(timeline, [
      'cf:GET /user/tokens/verify',
      'bing:GetUserSites',
      'cf:GET /zones',
      'bing:AddSite',
      'bing:GetUserSites',
      'cf:GET /zones/Z/dns_records',
      'cf:POST /zones/Z/dns_records',
      'doh:CNAME',
      'bing:VerifySite',
      'bing:SubmitFeed',
    ])
    const cname = env.cloudflare.calls.find((call) => call.method === 'POST').body
    assert.deepEqual(cname, {
      type: 'CNAME',
      name: `${env.bing.code}.example.com`,
      content: 'verify.bing.com',
      ttl: 1,
      proxied: false,
    })
    assert.ok(env.cloudflare.calls.every((call) => ['GET', 'POST'].includes(call.method)))
    assert.match(result.out, /新增 CNAME \[已隐藏\] → verify\.bing\.com/)
    assertNoSecrets(assert, result, secrets(env.bing))
  })

  it('新站的计划模式只读', async () => {
    const env = setup()
    const result = await runProvision(['--env', 'production', '--only', 'bing'], {
      fetch: env.net.fetch,
      keychain: KEYCHAIN,
    })
    assert.match(result.out, /bing）：待执行，example\.com 尚未添加/)
    assert.match(result.out, /AddSite https:\/\/example\.com\//)
    assert.deepEqual(methods(env.bing), ['GetUserSites'])
    assert.ok(env.cloudflare.calls.every((call) => call.method === 'GET'))
  })

  it('VerifySite 返回 false：失败、保留 CNAME，并给出从 GSC 导入的兜底', async () => {
    const env = setup({ bing: { verify: false } })
    const result = await runProvision(['--env', 'production', '--only', 'bing', '--apply'], {
      fetch: env.net.fetch,
      keychain: KEYCHAIN,
    })
    assert.match(result.out, /bing）：失败，example\.com：VerifySite 返回 false（CNAME 已保留）/)
    assert.match(result.out, /从 GSC 导入/)
    assert.equal(env.cloudflare.state.records.length, 1)
    assert.ok(!methods(env.bing).includes('SubmitFeed'))
    assert.equal(result.code, 1)
    assertNoSecrets(assert, result, secrets(env.bing))
  })

  for (const status of [401, 403])
    it(`key 无效（HTTP ${status}）：失败，不带 URL 或响应体`, async () => {
      const env = setup({ bing: { status } })
      const result = await runProvision(['--env', 'production', '--only', 'bing'], {
        fetch: env.net.fetch,
        keychain: KEYCHAIN,
      })
      assert.match(
        result.out,
        new RegExp(`bing）：失败，Bing GetUserSites 被拒绝（HTTP ${status}）：API key 无效`),
      )
      assert.ok(!result.out.includes('ssl.bing.com'))
      assert.ok(!result.out.includes('echo'))
      assert.equal(result.code, 1)
      assertNoSecrets(assert, result, secrets(env.bing))
    })

  it('JSON 端点返回 404：阻塞，提示查看新接口', async () => {
    const env = setup({ bing: { status: 404 } })
    const result = await runProvision(['--env', 'production', '--only', 'bing'], {
      fetch: env.net.fetch,
      keychain: KEYCHAIN,
    })
    assert.match(result.out, /bing）：阻塞，Bing JSON 端点返回 404/)
    assert.match(result.out, /新接口/)
    assert.equal(result.code, 3)
    assertNoSecrets(assert, result, secrets(env.bing))
  })

  it('缺 key：阻塞并写明条目名，不访问 Bing', async () => {
    const env = setup()
    const result = await runProvision(['--env', 'production', '--only', 'bing'], {
      fetch: env.net.fetch,
      keychain: { 'cloudflare-api-token': CF_TOKEN },
    })
    assert.match(result.out, /缺少 bing-webmaster-api-key/)
    assert.equal(env.bing.calls.length, 0)
  })

  it('新站需要 DNS 而 Cloudflare 凭据不可用：阻塞；已验证站点不受影响', async () => {
    const env = setup({
      bing: {
        sites: [verifiedSite('a.com')],
        feeds: { 'https://a.com/': ['https://a.com/sitemap.xml'] },
      },
    })
    const result = await runProvision(['--env', 'production', '--only', 'bing'], {
      fetch: env.net.fetch,
      keychain: { 'bing-webmaster-api-key': BING_KEY },
      hosts: ['a.com', 'b.com'],
    })
    assert.match(result.out, /a\.com 已验证，站点地图已提交；b\.com 需要 DNS 验证/)
    assert.match(result.out, /缺少 cloudflare-api-token/)
    assert.deepEqual(result.manifest.environments.production.bing.sites, ['https://a.com/'])
  })

  it('DnsVerificationCode 形状不对或不属于该域名：失败，不写 CNAME', async () => {
    for (const dns of [
      `${'f'.repeat(32)}.evil.com`,
      `${'f'.repeat(31)}.example.com`,
      `${'g'.repeat(32)}.example.com`,
      `${'f'.repeat(32)}.x.example.com`,
      `${'f'.repeat(32)}.example.com.evil.com`,
      'example.com',
    ]) {
      const env = setup({
        bing: {
          sites: [
            {
              Url: 'https://example.com/',
              IsVerified: false,
              AuthenticationCode: 'f'.repeat(32),
              DnsVerificationCode: dns,
            },
          ],
        },
      })
      const result = await runProvision(['--env', 'production', '--only', 'bing', '--apply'], {
        fetch: env.net.fetch,
        keychain: KEYCHAIN,
      })
      assert.match(result.out, /DnsVerificationCode 的形状不是/, dns)
      assert.equal(result.code, 1)
      assert.ok(
        env.cloudflare.calls.every((call) => call.method === 'GET'),
        dns,
      )
      assert.ok(!methods(env.bing).includes('VerifySite'))
    }
  })

  it('Cloudflare 令牌校验失败且新站需要写 DNS：失败，退出码 1', async () => {
    const env = setup({ cloudflare: { deny: { 'token:verify': 401 } } })
    const result = await runProvision(['--env', 'production', '--only', 'bing'], {
      fetch: env.net.fetch,
      keychain: KEYCHAIN,
    })
    assert.match(
      result.out,
      /bing）：失败，example\.com 需要写 DNS 验证记录，但 Cloudflare 凭据校验失败/,
    )
    assert.equal(result.code, 1)
  })

  it('zone 未激活：阻塞，不 AddSite、不写 CNAME、不等 DoH', async () => {
    const env = setup({
      cloudflare: { zones: [{ id: ZONE_ID, name: 'example.com', status: 'pending' }] },
    })
    const result = await runProvision(['--env', 'production', '--only', 'bing', '--apply'], {
      fetch: env.net.fetch,
      keychain: KEYCHAIN,
    })
    assert.match(
      result.out,
      /bing）：阻塞，example\.com 所在的 Cloudflare zone example\.com 状态为 pending/,
    )
    assert.equal(result.code, 3)
    assert.deepEqual(methods(env.bing), ['GetUserSites'])
    assert.ok(env.cloudflare.calls.every((call) => call.method === 'GET' && call.service !== 'doh'))
  })

  it('Bing、Cloudflare 与 DoH 的请求都不跟随重定向', async () => {
    const env = setup()
    await runProvision(['--env', 'production', '--only', 'bing', '--apply'], {
      fetch: env.net.fetch,
      keychain: KEYCHAIN,
    })
    const hosts = new Set(env.net.all.map((call) => call.host))
    for (const host of ['ssl.bing.com', 'api.cloudflare.com', 'cloudflare-dns.com'])
      assert.ok(hosts.has(host), host)
    assert.ok(env.net.all.every((call) => call.redirect === 'error'))
  })

  it('--env staging 时不适用', async () => {
    const env = setup()
    const result = await runProvision(['--env', 'staging', '--only', 'bing'], {
      fetch: env.net.fetch,
      keychain: KEYCHAIN,
    })
    assert.match(result.out, /bing）：不适用/)
    assert.equal(env.net.all.length, 0)
  })
})

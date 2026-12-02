import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  combineFetch,
  fakeClock,
  fakeCloudflareDns,
  OTHER_ZONE_ID,
  ZONE_ID,
} from '../growth/steps/cloudflare-dns.fakes.mjs'
import {
  assertDnsRequestAllowed,
  CloudflareApiError,
  CloudflareDnsGuardError,
  createCloudflareDnsApi,
  normalizeTxt,
  waitForDnsRecord,
  zoneCandidates,
} from './cloudflare-api.mjs'

const TOKEN = 'cf-test-token-should-never-leak'
const client = (cloudflare) => {
  const net = combineFetch(cloudflare)
  return { api: createCloudflareDnsApi({ token: TOKEN, fetch: net.fetch }), net }
}

describe('Cloudflare DNS 客户端（add-growth-autoprovision 4.2）', () => {
  it('子域名按最长后缀映射到 zone', async () => {
    assert.deepEqual(zoneCandidates('App.Example.co.uk.'), [
      'app.example.co.uk',
      'example.co.uk',
      'co.uk',
    ])
    const cloudflare = fakeCloudflareDns({
      zones: [
        { id: ZONE_ID, name: 'example.com', status: 'active' },
        { id: OTHER_ZONE_ID, name: 'shop.example.com', status: 'active' },
      ],
    })
    const { api } = client(cloudflare)
    assert.deepEqual(await api.findZone('app.example.com'), {
      id: ZONE_ID,
      name: 'example.com',
      status: 'active',
    })
    assert.equal((await api.findZone('a.shop.example.com')).id, OTHER_ZONE_ID)
    assert.equal(await api.findZone('example.org'), null)
    const queried = cloudflare.calls.filter((call) => call.path.endsWith('/zones'))
    assert.deepEqual(
      queried.slice(0, 2).map((call) => new URLSearchParams(call.query).get('name')),
      ['app.example.com', 'example.com'],
    )
  })

  it('已有同值记录时不重复创建；TXT 内容加引号、TTL 自动；CNAME 不开代理', async () => {
    const cloudflare = fakeCloudflareDns({
      records: [
        // 旧记录可能不带引号，也算同值
        {
          id: 'r0',
          zone_id: ZONE_ID,
          type: 'TXT',
          name: 'example.com',
          content: 'google-site-verification=unquoted-old',
        },
        {
          id: 'r1',
          zone_id: ZONE_ID,
          type: 'TXT',
          name: 'example.com',
          content: '"google-site-verification=abcdefgh"',
        },
      ],
    })
    const { api } = client(cloudflare)
    const zone = await api.findZone('example.com')
    const txt = (value, name = 'example.com') =>
      api.ensureRecord(zone, { type: 'TXT', name, value })
    assert.deepEqual(await txt('google-site-verification=abcdefgh'), { created: false })
    assert.deepEqual(await txt('google-site-verification=unquoted-old'), { created: false })
    assert.equal((await txt('google-site-verification=new-value', 'Example.com.')).created, true)
    const cname = await api.ensureRecord(zone, {
      type: 'CNAME',
      name: 'abc.example.com',
      value: 'verify.bing.com.',
    })
    assert.equal(cname.created, true)
    assert.deepEqual(
      await api.ensureRecord(zone, {
        type: 'CNAME',
        name: 'abc.example.com',
        value: 'VERIFY.bing.com',
      }),
      { created: false },
    )
    const posts = cloudflare.calls.filter((call) => call.method === 'POST').map((call) => call.body)
    assert.deepEqual(posts, [
      {
        type: 'TXT',
        name: 'example.com',
        content: '"google-site-verification=new-value"',
        ttl: 1,
      },
      {
        type: 'CNAME',
        name: 'abc.example.com',
        content: 'verify.bing.com',
        ttl: 1,
        proxied: false,
      },
    ])
    assert.equal(normalizeTxt('"ab" "cd"'), 'abcd')
  })

  it('越界的记录名、别的 CNAME 目标、任意 TXT 内容与未经 findZone 的 zone 都被拒绝，且不发请求', async () => {
    const cloudflare = fakeCloudflareDns({
      zones: [
        { id: ZONE_ID, name: 'example.com', status: 'active' },
        { id: OTHER_ZONE_ID, name: 'other.com', status: 'active' },
      ],
    })
    const { api, net } = client(cloudflare)
    const zone = await api.findZone('example.com')
    const before = net.all.length
    const rejected = [
      ['TXT', 'evil.com', 'google-site-verification=abcdefgh'],
      ['TXT', 'notexample.com', 'google-site-verification=abcdefgh'],
      ['TXT', 'example.com.evil.com', 'google-site-verification=abcdefgh'],
      ['TXT', 'example.com', 'v=spf1 include:evil.com -all'],
      ['TXT', 'example.com', '"v=DMARC1; p=none"'],
      ['TXT', 'example.com', 'google-site-verification=a b'],
      ['TXT', 'example.com', 'google-site-verification=ab"cd'],
      ['CNAME', 'x.example.com', 'evil.com'],
      ['CNAME', 'x.example.com', 'verify.bing.com.evil.com'],
      ['CNAME', 'x.other.com', 'verify.bing.com'],
      ['A', 'x.example.com', '192.0.2.1'],
    ]
    for (const [type, name, value] of rejected)
      await assert.rejects(
        api.ensureRecord(zone, { type, name, value }),
        CloudflareDnsGuardError,
        `${type} ${name} ${value}`,
      )
    await assert.rejects(
      api.createTxtRecord(zone, { name: 'evil.com', value: 'google-site-verification=abcdefgh' }),
      CloudflareDnsGuardError,
    )
    await assert.rejects(
      api.createCnameRecord(zone, { name: 'x.example.com', target: 'evil.com' }),
      CloudflareDnsGuardError,
    )
    // 调用方伪造 zone 名：写入只认 findZone 查到的 id → 名称映射
    await assert.rejects(
      api.ensureRecord(
        { id: OTHER_ZONE_ID, name: 'other.com' },
        { type: 'TXT', name: 'other.com', value: 'google-site-verification=abcdefgh' },
      ),
      /经 findZone 查到的 zone/,
    )
    await assert.rejects(
      api.ensureRecord(
        { id: ZONE_ID, name: 'evil.com' },
        { type: 'TXT', name: 'evil.com', value: 'google-site-verification=abcdefgh' },
      ),
      CloudflareDnsGuardError,
    )
    assert.equal(net.all.length, before)
  })

  it('TXT 值含引号（会被拆成多段 TXT）与 zone 顶点的 CNAME 都被拒绝，且不发请求', async () => {
    const cloudflare = fakeCloudflareDns({
      zones: [{ id: ZONE_ID, name: 'example.com', status: 'active' }],
    })
    const { api, net } = client(cloudflare)
    const zone = await api.findZone('example.com')
    const before = net.all.length
    for (const value of [
      // 去引号合并后像 Google 验证值，但写出去是两段 TXT
      'google-site-verification=abcd" "efgh1234',
      // 调用方自己加了引号
      '"google-site-verification=abcdefgh"',
      'google-site-verification=abcdefgh"',
    ]) {
      await assert.rejects(
        api.ensureRecord(zone, { type: 'TXT', name: 'example.com', value }),
        /TXT 值不能含引号/,
        value,
      )
      await assert.rejects(
        api.createTxtRecord(zone, { name: 'example.com', value }),
        /TXT 值不能含引号/,
        value,
      )
    }
    for (const name of ['example.com', 'EXAMPLE.com.'])
      await assert.rejects(
        api.ensureRecord(zone, { type: 'CNAME', name, value: 'verify.bing.com' }),
        /CNAME 不能写在 zone 顶点 example\.com/,
        name,
      )
    await assert.rejects(
      api.createCnameRecord(zone, { name: 'example.com', target: 'verify.bing.com' }),
      /zone 顶点/,
    )
    assert.equal(net.all.length, before)
    // 请求层白名单同样拒绝：多段 TXT 内容与顶点 CNAME
    const path = `/zones/${ZONE_ID}/dns_records`
    assert.throws(
      () =>
        assertDnsRequestAllowed(
          'POST',
          path,
          {
            type: 'TXT',
            name: 'example.com',
            content: '"google-site-verification=abcd" "efgh1234"',
            ttl: 1,
          },
          { zoneName: 'example.com' },
        ),
      /TXT 值不能含引号/,
    )
    assert.throws(
      () =>
        assertDnsRequestAllowed(
          'POST',
          path,
          {
            type: 'CNAME',
            name: 'example.com',
            content: 'verify.bing.com',
            ttl: 1,
            proxied: false,
          },
          { zoneName: 'example.com' },
        ),
      /zone 顶点/,
    )
    // 合法值不受影响：zone 根上的单段 TXT、子域名上的 CNAME
    assert.doesNotThrow(() =>
      assertDnsRequestAllowed(
        'POST',
        path,
        {
          type: 'TXT',
          name: 'example.com',
          content: '"google-site-verification=abcdefgh"',
          ttl: 1,
        },
        { zoneName: 'example.com' },
      ),
    )
    assert.doesNotThrow(() =>
      assertDnsRequestAllowed(
        'POST',
        path,
        {
          type: 'CNAME',
          name: 'x.example.com',
          content: 'verify.bing.com',
          ttl: 1,
          proxied: false,
        },
        { zoneName: 'example.com' },
      ),
    )
    // 拒绝信息不含令牌
    const error = await api
      .ensureRecord(zone, { type: 'CNAME', name: 'example.com', value: 'verify.bing.com' })
      .catch((caught) => caught)
    assert.ok(error instanceof CloudflareDnsGuardError)
    assert.ok(!error.message.includes(TOKEN))
  })

  it('CNAME 与同名其他记录冲突时报错，不修改已有记录', async () => {
    const cloudflare = fakeCloudflareDns({
      records: [
        { id: 'r0', zone_id: ZONE_ID, type: 'A', name: 'www.example.com', content: '192.0.2.1' },
      ],
    })
    const { api } = client(cloudflare)
    const zone = await api.findZone('example.com')
    await assert.rejects(
      api.ensureRecord(zone, {
        type: 'CNAME',
        name: 'www.example.com',
        value: 'verify.bing.com',
      }),
      /已有 A 记录/,
    )
    assert.ok(cloudflare.calls.every((call) => call.method === 'GET'))
  })

  it('403 时提示缺少的权限名，只保留状态码与错误码', async () => {
    for (const [deny, permission] of [
      ['dns:create', 'DNS Write'],
      ['zone:list', 'Zone Read'],
      ['dns:list', 'DNS Read'],
    ]) {
      const cloudflare = fakeCloudflareDns({ deny: { [deny]: 403 }, echo: `echo ${TOKEN}` })
      const { api } = client(cloudflare)
      const attempt =
        deny === 'zone:list'
          ? api.findZone('example.com')
          : api.findZone('example.com').then((zone) =>
              api.ensureRecord(zone, {
                type: 'TXT',
                name: 'example.com',
                value: 'google-site-verification=abcdefgh',
              }),
            )
      await assert.rejects(attempt, (error) => {
        assert.ok(error instanceof CloudflareApiError)
        assert.equal(error.status, 403)
        assert.match(error.message, new RegExp(`缺少「${permission}」权限`))
        assert.ok(!error.message.includes(TOKEN))
        assert.ok(!error.message.includes('echo'))
        return true
      })
    }
  })

  it('所有请求（含 DoH）都不跟随重定向', async () => {
    const cloudflare = fakeCloudflareDns()
    const { api, net } = client(cloudflare)
    await api.verifyToken()
    const zone = await api.findZone('example.com')
    await api.ensureRecord(zone, {
      type: 'TXT',
      name: 'example.com',
      value: 'google-site-verification=abcdefgh',
    })
    await waitForDnsRecord({
      name: 'example.com',
      type: 'TXT',
      value: 'google-site-verification=abcdefgh',
      fetch: net.fetch,
      ...fakeClock(),
    })
    assert.ok(net.all.length >= 5)
    assert.ok(net.all.every((call) => call.redirect === 'error'))
  })

  it('令牌校验返回状态', async () => {
    assert.deepEqual(await client(fakeCloudflareDns()).api.verifyToken(), {
      status: 'active',
      expiresOn: null,
    })
    await assert.rejects(
      client(fakeCloudflareDns({ deny: { 'token:verify': 401 } })).api.verifyToken(),
      /HTTP 401.*无效/,
    )
  })

  it('白名单：其他方法、路径与记录类型都被拒绝，且不发出请求', async () => {
    const allowed = [
      ['GET', '/user/tokens/verify'],
      ['GET', '/zones'],
      ['GET', `/zones/${ZONE_ID}/dns_records`],
    ]
    for (const [method, path] of allowed) assertDnsRequestAllowed(method, path)
    const post = `/zones/${ZONE_ID}/dns_records`
    const context = { zoneName: 'example.com' }
    assertDnsRequestAllowed(
      'POST',
      post,
      { type: 'TXT', name: 'example.com', content: '"google-site-verification=abcdefgh"', ttl: 1 },
      context,
    )
    assertDnsRequestAllowed(
      'POST',
      post,
      {
        type: 'CNAME',
        name: `${'f'.repeat(32)}.app.example.com`,
        content: 'verify.bing.com',
        ttl: 1,
        proxied: false,
      },
      context,
    )
    const denied = [
      ['PUT', `/zones/${ZONE_ID}/dns_records/r1`],
      ['PATCH', `/zones/${ZONE_ID}/dns_records/r1`],
      ['DELETE', `/zones/${ZONE_ID}/dns_records/r1`],
      ['DELETE', `/zones/${ZONE_ID}/dns_records`],
      ['GET', '/accounts/acct/workers/scripts'],
      ['GET', '/accounts/acct/storage/kv/namespaces'],
      ['POST', '/zones'],
      ['GET', `/zones/${ZONE_ID}`],
      ['GET', '/zones/not-a-zone-id/dns_records'],
    ]
    for (const [method, path] of denied)
      assert.throws(
        () => assertDnsRequestAllowed(method, path),
        CloudflareDnsGuardError,
        `${method} ${path}`,
      )
    const google = '"google-site-verification=abcdefgh"'
    for (const body of [
      { type: 'A', name: 'example.com', content: '192.0.2.1', ttl: 1 },
      { type: 'CNAME', name: 'x.example.com', content: 'verify.bing.com', ttl: 1, proxied: true },
      { type: 'CNAME', name: 'x.example.com', content: 'verify.bing.com', ttl: 1 },
      { type: 'CNAME', name: 'x.example.com', content: 'evil.com', ttl: 1, proxied: false },
      { type: 'CNAME', name: 'x.evil.com', content: 'verify.bing.com', ttl: 1, proxied: false },
      { type: 'TXT', name: 'example.com', content: google, ttl: 1, id: 'r1' },
      { type: 'TXT', name: 'example.com', content: '"anything"', ttl: 1 },
      { type: 'TXT', name: 'evil.com', content: google, ttl: 1 },
      { type: 'TXT', name: 'example.com', content: google, ttl: 3600 },
      undefined,
    ])
      assert.throws(
        () => assertDnsRequestAllowed('POST', post, body, context),
        CloudflareDnsGuardError,
        JSON.stringify(body),
      )
    // 没有 zone 名时，任何新增都被拒绝
    assert.throws(
      () =>
        assertDnsRequestAllowed('POST', post, {
          type: 'TXT',
          name: 'example.com',
          content: google,
          ttl: 1,
        }),
      CloudflareDnsGuardError,
    )
    // 客户端只暴露白名单内的操作
    const cloudflare = fakeCloudflareDns()
    const { api, net } = client(cloudflare)
    assert.deepEqual(Object.keys(api).sort(), [
      'createCnameRecord',
      'createTxtRecord',
      'ensureRecord',
      'findZone',
      'listRecords',
      'verifyToken',
    ])
    assert.ok(Object.isFrozen(api))
    await assert.rejects(api.listRecords('../../accounts/x'), /zone id/)
    assert.equal(net.all.length, 0)
    assert.ok(!JSON.stringify(api).includes(TOKEN))
  })
})

describe('DoH 轮询', () => {
  it('记录可见后返回；TXT 去引号、CNAME 去结尾的点', async () => {
    const cloudflare = fakeCloudflareDns({
      records: [
        { id: 'r1', zone_id: ZONE_ID, type: 'TXT', name: 'example.com', content: '"token-1"' },
        {
          id: 'r2',
          zone_id: ZONE_ID,
          type: 'CNAME',
          name: 'x.example.com',
          content: 'verify.bing.com',
        },
      ],
    })
    const { fetch } = combineFetch(cloudflare)
    const clock = fakeClock()
    assert.equal(
      (
        await waitForDnsRecord({
          name: 'example.com',
          type: 'TXT',
          value: 'token-1',
          fetch,
          ...clock,
        })
      ).visible,
      true,
    )
    assert.equal(
      (
        await waitForDnsRecord({
          name: 'x.example.com',
          type: 'CNAME',
          value: 'verify.bing.com',
          fetch,
          ...clock,
        })
      ).visible,
      true,
    )
    const doh = cloudflare.calls.filter((call) => call.service === 'doh')
    assert.equal(doh.length, 2)
    assert.equal(clock.elapsed, 0)
  })

  it('创建后几次查询才可见时继续轮询', async () => {
    const cloudflare = fakeCloudflareDns({ dohDelay: 3 })
    const { api } = client(cloudflare)
    const zone = await api.findZone('example.com')
    await api.ensureRecord(zone, {
      type: 'TXT',
      name: 'example.com',
      value: 'google-site-verification=late-value',
    })
    const { fetch } = combineFetch(cloudflare)
    const clock = fakeClock()
    const result = await waitForDnsRecord({
      name: 'example.com',
      type: 'TXT',
      value: 'google-site-verification=late-value',
      fetch,
      ...clock,
    })
    assert.deepEqual(result, { visible: true, attempts: 4, waitedMs: 30_000 })
  })

  it('最多等 5 分钟，超时返回不可见', async () => {
    const cloudflare = fakeCloudflareDns({ dohNever: true })
    const { fetch } = combineFetch(cloudflare)
    const clock = fakeClock()
    const result = await waitForDnsRecord({
      name: 'example.com',
      type: 'TXT',
      value: 'never',
      fetch,
      ...clock,
    })
    assert.equal(result.visible, false)
    assert.ok(clock.elapsed <= 300_000)
    assert.equal(clock.elapsed, 300_000)
    assert.equal(result.attempts, 31)
    // DoH 走 accept: application/dns-json，不经本机 dig
    assert.ok(cloudflare.calls.every((call) => call.service === 'doh'))
  })
})

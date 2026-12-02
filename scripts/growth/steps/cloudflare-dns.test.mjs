import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createRedactor } from '../lib/redact.mjs'
import {
  assertNoSecrets,
  combineFetch,
  fakeCloudflareDns,
  fakeKeychain,
  runProvision,
} from './cloudflare-dns.fakes.mjs'
import { cloudflareDnsStep } from './cloudflare-dns.mjs'

const TOKEN = 'cf-api-token-secret-0004'

function ctxFor(cloudflare, values = { 'cloudflare-api-token': TOKEN }) {
  const redact = createRedactor()
  return {
    keychain: fakeKeychain(values, redact),
    redact,
    fetch: combineFetch(cloudflare).fetch,
    results: new Map(),
  }
}

describe('cloudflare-dns 内部步骤（add-growth-autoprovision 4.2）', () => {
  it('缺令牌：阻塞并列出条目名，不发请求', async () => {
    const cloudflare = fakeCloudflareDns()
    const ctx = ctxFor(cloudflare, {})
    const result = await cloudflareDnsStep.run(ctx)
    assert.equal(result.status, 'blocked')
    assert.equal(result.missing[0].item, 'cloudflare-api-token')
    assert.equal(ctx.cloudflareDns, undefined)
    assert.equal(cloudflare.calls.length, 0)
  })

  it('令牌有效：ok，把客户端放到 ctx.cloudflareDns，结果中不含令牌', async () => {
    const cloudflare = fakeCloudflareDns()
    const ctx = ctxFor(cloudflare)
    const result = await cloudflareDnsStep.run(ctx)
    assert.equal(result.status, 'ok')
    assert.ok(ctx.cloudflareDns)
    assert.ok(!JSON.stringify(result).includes(TOKEN))
    assert.deepEqual(
      cloudflare.calls.map((call) => `${call.method} ${call.path}`),
      ['GET /client/v4/user/tokens/verify'],
    )
  })

  it('令牌无效（401）或已停用：失败', async () => {
    const invalid = ctxFor(fakeCloudflareDns({ deny: { 'token:verify': 401 }, echo: TOKEN }))
    const result = await cloudflareDnsStep.run(invalid)
    assert.equal(result.status, 'failed')
    assert.match(result.summary, /HTTP 401/)
    assert.ok(!result.summary.includes(TOKEN))
    assert.equal(invalid.cloudflareDns, undefined)
    const disabled = await cloudflareDnsStep.run(
      ctxFor(fakeCloudflareDns({ tokenStatus: 'disabled' })),
    )
    assert.equal(disabled.status, 'failed')
    assert.match(disabled.summary, /disabled/)
  })

  it('不能用 --only 点名；被 gsc / bing 依赖时自动带上，输出中不含令牌', async () => {
    const cloudflare = fakeCloudflareDns()
    const named = await runProvision(['--only', 'cloudflare-dns'], {
      fetch: combineFetch(cloudflare).fetch,
    })
    assert.equal(named.code, 2)
    const result = await runProvision(['--env', 'production', '--only', 'bing'], {
      fetch: combineFetch(cloudflare).fetch,
      keychain: { 'cloudflare-api-token': TOKEN },
    })
    assert.match(result.out, /Cloudflare DNS 凭据（cloudflare-dns）：已就绪/)
    assertNoSecrets(assert, result, [TOKEN])
  })
})

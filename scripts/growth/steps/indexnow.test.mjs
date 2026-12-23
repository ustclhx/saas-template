import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { assertNoSecrets, runProvision } from './cloudflare-dns.fakes.mjs'

const KEY = 'indexnow-key-secret-0003'

/** 假站点地图与 IndexNow 端点；fail 中的主机提交时返回 500。 */
function fakeSites({ fail = [] } = {}) {
  const calls = []
  async function fetch(input, init = {}) {
    const url = new URL(input)
    calls.push({ host: url.hostname, method: init.method ?? 'GET', body: init.body })
    if (url.hostname === 'api.indexnow.org') {
      const body = JSON.parse(init.body)
      return new Response(null, { status: fail.includes(body.host) ? 500 : 200 })
    }
    if (url.pathname === '/sitemap.xml')
      return new Response(
        `<urlset><url><loc>https://${url.hostname}/</loc></url><url><loc>https://${url.hostname}/pricing</loc></url></urlset>`,
      )
    return new Response(null, { status: 404 })
  }
  return { fetch, calls }
}

describe('indexnow 步骤（add-growth-autoprovision 4.5）', () => {
  it('未设置 INDEXNOW_KEY：不适用，不发请求', async () => {
    const sites = fakeSites()
    const result = await runProvision(['--env', 'production', '--only', 'indexnow', '--apply'], {
      fetch: sites.fetch,
    })
    assert.match(result.out, /IndexNow 提交（indexnow）：不适用，未设置环境变量 INDEXNOW_KEY/)
    assert.equal(sites.calls.length, 0)
    assert.equal(result.code, 0)
  })

  it('计划模式只列出将提交的站点，不发送', async () => {
    const sites = fakeSites()
    const result = await runProvision(['--env', 'production', '--only', 'indexnow'], {
      fetch: sites.fetch,
      env: { INDEXNOW_KEY: KEY },
      hosts: ['a.com', 'b.com'],
    })
    assert.match(result.out, /indexnow）：待执行，将提交 2 个站点/)
    assert.match(result.out, /向 IndexNow 提交 https:\/\/a\.com /)
    assert.match(result.out, /向 IndexNow 提交 https:\/\/b\.com /)
    assert.equal(sites.calls.length, 0)
    assertNoSecrets(assert, result, [KEY])
  })

  it('--apply 对每个生产访问域名提交一次；失败只告警，结果仍为 done', async () => {
    const sites = fakeSites({ fail: ['b.com'] })
    const result = await runProvision(['--env', 'production', '--only', 'indexnow', '--apply'], {
      fetch: sites.fetch,
      env: { INDEXNOW_KEY: KEY },
      hosts: ['a.com', 'b.com'],
    })
    assert.match(
      result.out,
      /indexnow）：已执行，https:\/\/a\.com 已提交 2 个地址；告警：https:\/\/b\.com 提交失败（indexnow status 500）/,
    )
    const posts = sites.calls.filter((call) => call.host === 'api.indexnow.org')
    assert.deepEqual(
      posts.map((call) => JSON.parse(call.body).host),
      ['a.com', 'b.com'],
    )
    assert.equal(JSON.parse(posts[0].body).key, KEY)
    assert.equal(result.code, 0)
    assertNoSecrets(assert, result, [KEY])
  })

  it('多站点：INDEXNOW_KEYS 登记的域名用自己的密钥，其余用 INDEXNOW_KEY；没有可用密钥的只告警', async () => {
    const OWN = 'own-site-key-0004'
    const args = ['--env', 'production', '--only', 'indexnow', '--apply']
    const hosts = ['a.com', 'b.com']
    const both = fakeSites()
    const result = await runProvision(args, {
      fetch: both.fetch,
      env: { INDEXNOW_KEY: ` ${KEY}\n`, INDEXNOW_KEYS: `b.com=${OWN}` },
      hosts,
    })
    const bodies = both.calls
      .filter((call) => call.host === 'api.indexnow.org')
      .map((call) => JSON.parse(call.body))
    assert.deepEqual(
      bodies.map(({ key, keyLocation }) => [key, keyLocation]),
      [
        [KEY, `https://a.com/${KEY}.txt`],
        [OWN, `https://b.com/${OWN}.txt`],
      ],
    )
    assertNoSecrets(assert, result, [KEY, OWN])

    const one = fakeSites()
    const partial = await runProvision(args, {
      fetch: one.fetch,
      env: { INDEXNOW_KEYS: `b.com=${OWN}` },
      hosts,
    })
    assert.match(partial.out, /告警：https:\/\/a\.com 没有可用密钥，未提交/)
    assert.equal(one.calls.filter((call) => call.host === 'api.indexnow.org').length, 1)
    assertNoSecrets(assert, partial, [OWN])
  })

  it('--env staging 时不适用', async () => {
    const sites = fakeSites()
    const result = await runProvision(['--env', 'staging', '--only', 'indexnow', '--apply'], {
      fetch: sites.fetch,
      env: { INDEXNOW_KEY: KEY },
    })
    assert.match(result.out, /indexnow）：不适用/)
    assert.equal(sites.calls.length, 0)
  })
})

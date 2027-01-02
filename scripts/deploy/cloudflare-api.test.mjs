import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'node:test'
import {
  CloudflareApiError,
  createCloudflareApi,
  originFromConnectionString,
} from './cloudflare-api.mjs'
import { fakeCloudflare } from './test-fixtures.mjs'

const SECRET_URL = 'postgres://app:s3cr%40t-pass@db.example.com:6543/saas_staging'
const api = (fake) => createCloudflareApi({ token: 'tok', accountId: 'acct', fetch: fake.fetch })

test('lists walk every page for page- and cursor-based endpoints', async () => {
  const fake = fakeCloudflare({
    kv: Array.from({ length: 5 }, (_, i) => ({ id: `k${i}`, title: `kv-${i}` })),
    r2: Array.from({ length: 5 }, (_, i) => ({ name: `bucket-${i}` })),
    queue: Array.from({ length: 3 }, (_, i) => ({ queue_id: `q${i}`, queue_name: `queue-${i}` })),
    hyperdrive: [{ id: 'h0', name: 'hd' }],
  })
  const client = api(fake)
  assert.deepEqual(
    (await client.list('kv')).map((item) => item.name),
    [0, 1, 2, 3, 4].map((i) => `kv-${i}`),
  )
  assert.deepEqual((await client.list('r2')).at(-1), { id: 'bucket-4', name: 'bucket-4' })
  assert.deepEqual(
    await client.list('queue'),
    [0, 1, 2].map((i) => ({ id: `q${i}`, name: `queue-${i}` })),
  )
  assert.deepEqual(await client.list('hyperdrive'), [{ id: 'h0', name: 'hd' }])
  assert.equal(fake.calls.filter((call) => call.kind === 'kv').length, 3)
  assert.equal(fake.calls.filter((call) => call.kind === 'r2').length, 3)
  assert.match(fake.calls[0].path, /^\/client\/v4\/accounts\/acct\/storage\/kv\/namespaces$/)
  assert.equal(fake.calls[0].headers.authorization, 'Bearer tok')
})

test('lists keep duplicate names so the caller can refuse to pick one', async () => {
  const fake = fakeCloudflare({
    hyperdrive: [
      { id: 'h1', name: 'hyperdrive-staging' },
      { id: 'h2', name: 'other' },
      { id: 'h3', name: 'hyperdrive-staging' },
    ],
  })
  const same = (await api(fake).list('hyperdrive')).filter(
    (item) => item.name === 'hyperdrive-staging',
  )
  assert.deepEqual(
    same.map((item) => item.id),
    ['h1', 'h3'],
  )
})

test('creates use the documented request bodies', async () => {
  const fake = fakeCloudflare()
  const client = api(fake)
  assert.equal((await client.create('kv', 'cache-staging')).name, 'cache-staging')
  assert.deepEqual(await client.create('r2', 'files-staging'), {
    id: 'files-staging',
    name: 'files-staging',
  })
  assert.ok((await client.create('queue', 'email-staging')).id)
  const bodies = fake.calls.map((call) => call.body)
  assert.deepEqual(bodies, [
    { title: 'cache-staging' },
    { name: 'files-staging' },
    { queue_name: 'email-staging' },
  ])
})

test('403 becomes a missing-permission error with status and codes only', async () => {
  const fake = fakeCloudflare({}, { deny: { 'queue:create': 403, 'kv:list': 403 } })
  const client = api(fake)
  await assert.rejects(client.create('queue', 'email-staging'), (error) => {
    assert.ok(error instanceof CloudflareApiError)
    assert.equal(error.status, 403)
    assert.deepEqual(error.codes, [10000])
    assert.match(error.message, /缺少「Queues Write」权限/)
    assert.doesNotMatch(error.message, /secret body echo/)
    return true
  })
  await assert.rejects(client.list('kv'), /Workers KV Storage Read/)
  // 已存在同名 KV 时 400：保留状态与错误码
  const dup = fakeCloudflare({ kv: [{ id: 'k', title: 'cache-staging' }] })
  await assert.rejects(api(dup).create('kv', 'cache-staging'), /HTTP 400，Cloudflare 错误码 10014/)
})

test('hyperdrive create puts the connection string only in the request body', async () => {
  const fake = fakeCloudflare()
  const client = api(fake)
  const plain = await client.create('hyperdrive', 'hyperdrive-staging', {
    connectionString: SECRET_URL,
  })
  const cached = await client.create('hyperdrive', 'hyperdrive-cached-staging', {
    connectionString: SECRET_URL,
    cached: true,
  })
  assert.deepEqual(Object.keys(plain).sort(), ['id', 'name'])
  assert.doesNotMatch(JSON.stringify([plain, cached]), /s3cr|db\.example/)
  const [first, second] = fake.calls.map((call) => call.body)
  assert.deepEqual(first.origin, {
    scheme: 'postgres',
    host: 'db.example.com',
    port: 6543,
    database: 'saas_staging',
    user: 'app',
    password: 's3cr@t-pass',
  })
  assert.deepEqual(first.caching, { disabled: true })
  assert.deepEqual(second.caching, { disabled: false, max_age: 60 })
  for (const call of fake.calls) assert.doesNotMatch(call.path + call.query, /s3cr/)

  const failing = fakeCloudflare({}, { deny: { 'hyperdrive:create': 403 } })
  await assert.rejects(
    api(failing).create('hyperdrive', 'hd', { connectionString: SECRET_URL }),
    (error) => {
      assert.match(error.message, /Hyperdrive Write/)
      assert.doesNotMatch(error.message, /s3cr|db\.example|app:/)
      return true
    },
  )
})

test('connection string errors never echo the input', () => {
  for (const value of ['not a url s3cr', 'mysql://u:s3cr@h/db', 'postgres://u@h/db', undefined])
    assert.throws(
      () => originFromConnectionString(value),
      (error) => !String(error.message).includes('s3cr'),
    )
  assert.equal(originFromConnectionString('postgresql://u:p@h/d').port, 5432)
})

test('network failures keep only the error category', async () => {
  const client = createCloudflareApi({
    token: 'tok',
    accountId: 'acct',
    sleep: async () => {},
    fetch: async () => {
      throw new TypeError('fetch failed for https://api.cloudflare.com?token=tok', {
        cause: { code: 'ENOTFOUND' },
      })
    },
  })
  await assert.rejects(client.list('kv'), (error) => {
    assert.match(error.message, /ENOTFOUND/)
    assert.doesNotMatch(error.message, /tok/)
    return true
  })
  assert.throws(() => createCloudflareApi({ token: '', accountId: 'a' }), /CLOUDFLARE_API_TOKEN/)
})

const reset = (code = 'ECONNRESET') => new TypeError('fetch failed', { cause: { code } })

/** 前 `drops` 次没收到响应，之后交给假接口；记录发出的方法。 */
function flaky(drops, { fake = fakeCloudflare(), error = reset, ...options } = {}) {
  const sent = []
  const client = createCloudflareApi({
    token: 'tok',
    accountId: 'acct',
    sleep: async () => {},
    ...options,
    fetch: async (input, init) => {
      sent.push(init.method)
      if (sent.length <= drops) throw error()
      return fake.fetch(input, init)
    },
  })
  return { client, sent }
}

test('只读请求没收到响应时重发，最多共发三次', async () => {
  const timeout = () => new DOMException('timeout', 'TimeoutError')
  for (const error of [reset, () => reset('UND_ERR_CONNECT_TIMEOUT'), timeout]) {
    const fake = fakeCloudflare({ kv: [{ id: 'k', title: 'cache' }] })
    const once = flaky(1, { fake, error })
    assert.deepEqual(await once.client.list('kv'), [{ id: 'k', name: 'cache' }])
    assert.equal(once.sent.length, 2)
  }
  const down = flaky(3)
  await assert.rejects(down.client.currentDeployment('web'), /网络错误（ECONNRESET）/)
  assert.equal(down.sent.length, 3)
})

test('重发不超过调用方给的总时限', async () => {
  // 剩余时间不够等：不等，也不再发
  const short = flaky(3)
  await assert.rejects(short.client.currentDeployment('web', { timeoutMs: 500 }), /ECONNRESET/)
  assert.equal(short.sent.length, 1)
  // 等待拖过了时限：不再发
  let clock = 0
  const late = flaky(3, {
    now: () => clock,
    sleep: async () => {
      clock += 2_000
    },
  })
  await assert.rejects(late.client.currentDeployment('web', { timeoutMs: 1_500 }), /请求超时/)
  assert.equal(late.sent.length, 1)
})

test('写请求、收到的任何响应与用法错误都只发一次', async () => {
  for (const [kind, options] of [
    ['kv'],
    ['r2'],
    ['queue'],
    ['hyperdrive', { connectionString: SECRET_URL }],
  ]) {
    const write = flaky(1)
    await assert.rejects(write.client.create(kind, 'name', options), /ECONNRESET/)
    assert.deepEqual(write.sent, ['POST'])
  }
  for (const status of [302, 404, 429, 500]) {
    const answered = flaky(0, {
      fake: { fetch: async () => new Response('not json', { status }) },
    })
    await assert.rejects(answered.client.list('kv'), new RegExp(`HTTP ${status}`))
    assert.equal(answered.sent.length, 1)
  }
  const misuse = flaky(1, { error: () => reset('UND_ERR_INVALID_ARG') })
  await assert.rejects(misuse.client.list('kv'), /UND_ERR_INVALID_ARG/)
  assert.equal(misuse.sent.length, 1)
})

test('不跟随重定向，也不当成断线重发', async (t) => {
  const hits = []
  const server = createServer((request, response) => {
    hits.push(request.url)
    response.writeHead(307, { location: '/target' }).end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const client = createCloudflareApi({
    token: 'tok',
    accountId: 'acct',
    base: `http://127.0.0.1:${server.address().port}`,
    sleep: async () => {},
  })
  await assert.rejects(client.currentDeployment('web'), CloudflareApiError)
  await assert.rejects(client.create('kv', 'name'), CloudflareApiError)
  assert.equal(hits.length, 2)
  assert.ok(!hits.includes('/target'))
})

/** 依次返回 `pages`（超出后一直返回最后一页），记录查询串。 */
function paged(pages) {
  const queries = []
  const client = createCloudflareApi({
    token: 'tok',
    accountId: 'acct',
    fetch: async (input) => {
      queries.push(new URL(input).searchParams)
      return Response.json(pages[Math.min(queries.length, pages.length) - 1])
    },
  })
  return { client, queries }
}
const named = (name) => ({ id: name, title: name, name, queue_id: name, queue_name: name })
const page = (names, result_info) => ({ success: true, result: names.map(named), result_info })

test('总数或总页数说明还有时，短页也继续读；对不上算读取失败', async () => {
  for (const kind of ['kv', 'queue', 'hyperdrive']) {
    const short = paged([page(['a'], { total_count: 2 }), page(['b'], { total_count: 2 })])
    assert.equal((await short.client.list(kind)).length, 2)
    for (const pages of [
      [page([], { total_count: 1 })],
      [page(['a'], { total_count: 2 }), page([], { total_count: 2 })],
      [page(['a'], { total_count: 2 }), page([], { total_count: 1 })],
      [page(['a', 'b'], { total_count: 1 })],
      // 第二页又把第一页发了一遍
      [page(['a'], { total_count: 2 })],
      [page(['a'], { page: 1, total_count: 2 })],
      [page([], { page: 2 })],
      [page([], { total_count: '2' })],
      [page([], { per_page: 5_000 })],
      [page([], [])],
      [page([], { count: 1 })],
      [page(['a'], { count: 2 })],
      [page(['a'], { count: '1' })],
      // 两页都给了总数且不同
      [page(['a'], { total_count: 2 }), page(['b'], { total_count: 3 })],
    ])
      await assert.rejects(paged(pages).client.list(kind), /列表失败：分页/, JSON.stringify(pages))
    // 总数可以在任何一页缺省
    for (const [first, second] of [
      [{ total_count: 2 }, {}],
      [{}, { total_count: 2 }],
    ]) {
      const { client } = paged([
        page(['a'], { page: 1, per_page: 1, count: 1, ...first }),
        page(['b'], { page: 2, per_page: 1, count: 1, ...second }),
      ])
      assert.equal((await client.list(kind)).length, 2)
    }
    // 真实接口的形状：五个字段都给
    const real = (names) =>
      page(names, {
        page: 1,
        per_page: 20,
        count: names.length,
        total_count: names.length,
        total_pages: names.length,
      })
    assert.equal((await paged([real(['a'])]).client.list(kind)).length, 1)
    assert.deepEqual(await paged([real([])]).client.list(kind), [])
    // 官方文档里分页信息是可选的：没有时读到不满一页为止
    assert.equal((await paged([page(['a'])]).client.list(kind)).length, 1)
  }
  await assert.rejects(paged([page([], { total_pages: 2 })]).client.list('queue'), /分页不完整/)
  const full = Array.from({ length: 100 }, (_, i) => `n${i}`)
  assert.equal((await paged([page(full), page(['x'])]).client.list('hyperdrive')).length, 101)
})

test('R2 只看游标：空页也继续读，游标不动或认不出算读取失败', async () => {
  const buckets = (names, result_info) => ({
    success: true,
    result: { buckets: names.map((name) => ({ name })) },
    result_info,
  })
  const { client, queries } = paged([
    buckets([], { cursor: 'one', total_count: 9 }),
    buckets(['a'], { cursor: 'two', total_count: 9 }),
    buckets(['b'], { total_count: 9 }),
  ])
  assert.deepEqual(
    (await client.list('r2')).map((item) => item.name),
    ['a', 'b'],
  )
  assert.deepEqual(
    queries.map((query) => query.get('cursor')),
    [null, 'one', 'two'],
  )
  for (const pages of [
    [buckets([], { cursor: 'one', total_count: 0 })],
    [buckets(['a'], { cursor: 'one', total_count: 1 }), buckets(['a'], { total_count: 1 })],
    [buckets([], { cursor: 7, total_count: 0 })],
    [buckets([], { cursor: null, total_count: 0 })],
    [buckets([])],
    [buckets([], null)],
    [buckets([], {})],
    [buckets([], { total_count: -1 })],
  ])
    await assert.rejects(paged(pages).client.list('r2'), /R2 列表失败：分页/)
})

test('等待重发时，上一次的计时器已经清掉', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const signals = []
  const client = createCloudflareApi({
    token: 'tok',
    accountId: 'acct',
    sleep: async () => t.mock.timers.tick(20_000),
    fetch: async (_input, { signal }) => {
      signals.push(signal)
      if (signals.length === 1) throw reset()
      return Response.json({ success: true, result: { deployments: [] } })
    },
  })
  assert.equal(await client.currentDeployment('web'), null)
  assert.deepEqual(
    signals.map((signal) => signal.aborted),
    [false, false],
  )
})

test('说过还有下一页而那一页是空的：算读取失败；只因满一页才多读的空页照常读完', async () => {
  for (const kind of ['kv', 'queue', 'hyperdrive']) {
    const declared = paged([
      page(['a'], { page: 1, per_page: 1, count: 1, total_pages: 2 }),
      page([], { page: 2, per_page: 1 }),
    ])
    await assert.rejects(declared.client.list(kind), /列表失败：分页不完整/)
    assert.equal(declared.queries.length, 2)
    const full = paged([page(['a'], { page: 1, per_page: 1 }), page([], { page: 2, per_page: 1 })])
    assert.equal((await full.client.list(kind)).length, 1)
    assert.equal(full.queries.length, 2)
  }
})

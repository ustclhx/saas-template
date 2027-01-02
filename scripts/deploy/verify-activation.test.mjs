import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createCloudflareApi } from './cloudflare-api.mjs'
import {
  declaresVersionMetadata,
  parseCliArgs,
  parseUpload,
  verifyActivation,
} from './verify-activation.mjs'

const WEB = { workerName: 'web-production', versionId: 'aaaaaaaa-0000-4000-8000-000000000001' }
const JOBS = { workerName: 'jobs-production', versionId: 'bbbbbbbb-0000-4000-8000-000000000002' }
const OLD = 'cccccccc-0000-4000-8000-000000000003'

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

/** 假 Cloudflare：按官方响应形状返回每个 Worker 当前部署，`deployments[名称]` 为 [版本 ID, 百分比] 列表。 */
function fakeApi(deployments) {
  const calls = []
  const fetch = async (input, init = {}) => {
    const url = new URL(input)
    calls.push({ path: url.pathname, query: url.search, headers: init.headers })
    const name = url.pathname.match(/\/workers\/scripts\/([^/]+)\/deployments$/)?.[1]
    const versions = deployments[name]
    if (!versions) return json({ success: false, errors: [{ code: 10007 }] }, 404)
    return json({
      success: true,
      result: {
        deployments: [
          {
            id: `dep-${name}`,
            source: 'wrangler',
            strategy: 'percentage',
            annotations: { 'workers/triggered_by': 'upload' },
            versions: versions.map(([version_id, percentage]) => ({ version_id, percentage })),
          },
        ],
      },
    })
  }
  return { api: createCloudflareApi({ token: 'tok', accountId: 'acct', fetch }), calls }
}

const healthReturning = (...ids) => {
  let index = 0
  return async () => {
    const id = ids[Math.min(index, ids.length - 1)]
    index += 1
    return json({
      status: 'ok',
      version: 'sha',
      db: { status: 'up' },
      ...(id && { workerVersionId: id }),
    })
  }
}

async function run(options) {
  const lines = []
  const code = await verifyActivation({
    uploads: { jobs: JOBS, web: WEB },
    healthUrl: 'https://app.example.com/api/health',
    attempts: 3,
    intervalMs: 1,
    sleep: async () => {},
    write: (line) => lines.push(line),
    ...options,
  })
  return { code, output: lines.join('\n') }
}

test('passes when both Workers serve only this upload at 100% and health agrees', async () => {
  const { api, calls } = fakeApi({
    'web-production': [[WEB.versionId, 100]],
    'jobs-production': [[JOBS.versionId, 100]],
  })
  const { code, output } = await run({ api, fetch: healthReturning(WEB.versionId) })
  assert.equal(code, 0)
  assert.match(output, /web（web-production）：版本 aaaaaaaa-.* 占 100%/)
  assert.equal(
    calls[0].path,
    '/client/v4/accounts/acct/workers/scripts/jobs-production/deployments',
  )
  assert.equal(calls[0].query, '?per_page=1')
  assert.doesNotMatch(output, /tok|acct/)
})

test('a gradual split between two versions fails with a split hint', async () => {
  const { api } = fakeApi({
    'web-production': [
      [WEB.versionId, 90],
      [OLD, 10],
    ],
    'jobs-production': [[JOBS.versionId, 100]],
  })
  const { code, output } = await run({ api, fetch: healthReturning(WEB.versionId) })
  assert.equal(code, 1)
  assert.match(output, /::error::web（web-production）当前部署有 2 个版本分流/)
  assert.match(output, /90%.*10%/)
  assert.match(output, /排查：当前部署在多个版本间分流/)
  assert.match(output, /第 3\/3 次核对未通过/)
})

test('a different active version fails even at 100%', async () => {
  const { api } = fakeApi({
    'web-production': [[WEB.versionId, 100]],
    'jobs-production': [[OLD, 100]],
  })
  const { code, output } = await run({ api, fetch: healthReturning(WEB.versionId) })
  assert.equal(code, 1)
  assert.match(output, /jobs（jobs-production）当前版本 cccccccc-.* 不是这次上传的 bbbbbbbb-/)
  assert.match(output, /排查：部署后又有别的部署覆盖了这次版本/)
})

test('health lagging behind the control plane is retried until the edge catches up', async () => {
  const { api } = fakeApi({
    'web-production': [[WEB.versionId, 100]],
    'jobs-production': [[JOBS.versionId, 100]],
  })
  const { code, output } = await run({ api, fetch: healthReturning(OLD, OLD, WEB.versionId) })
  assert.equal(code, 0)
  assert.match(output, /第 1\/3 次核对未通过：web 健康接口返回的 Worker 版本 cccccccc-/)
})

test('health that never matches fails with the propagation hint', async () => {
  const { api } = fakeApi({
    'web-production': [[WEB.versionId, 100]],
    'jobs-production': [[JOBS.versionId, 100]],
  })
  const { code, output } = await run({ api, fetch: healthReturning(OLD) })
  assert.equal(code, 1)
  assert.match(output, /排查：健康接口不正常，或 Worker 版本与控制面不一致/)
})

test('missing health version fails when the deployed web declares the binding', async () => {
  const deployments = {
    'web-production': [[WEB.versionId, 100]],
    'jobs-production': [[JOBS.versionId, 100]],
  }
  const required = await run({ api: fakeApi(deployments).api, fetch: healthReturning(null) })
  assert.equal(required.code, 1)
  assert.match(required.output, /没有返回 Worker 版本 ID/)
})

test('rollback to a tag without the binding never probes the health version field', async () => {
  const deployments = {
    'web-production': [[WEB.versionId, 100]],
    'jobs-production': [[JOBS.versionId, 100]],
  }
  // 边缘上可能还是上一版带的 Worker 版本 ID：探测了就会误报，所以根本不该请求
  let probes = 0
  const lingering = async () => {
    probes += 1
    return json({ status: 'ok', version: 'sha', workerVersionId: OLD })
  }
  const rollback = await run({
    api: fakeApi(deployments).api,
    fetch: lingering,
    checkHealthVersion: false,
  })
  assert.equal(rollback.code, 0)
  assert.equal(probes, 0)
  assert.match(rollback.output, /::warning::.*只核对了控制面/)
  // 控制面问题照样拦住
  const split = await run({
    api: fakeApi({
      ...deployments,
      'web-production': [
        [WEB.versionId, 50],
        [OLD, 50],
      ],
    }).api,
    fetch: lingering,
    checkHealthVersion: false,
  })
  assert.equal(split.code, 1)
  assert.equal(probes, 0)
})

for (const status of [401, 403])
  test(`API ${status} fails at once without retrying or echoing the body`, async () => {
    let calls = 0
    const fetch = async () => {
      calls += 1
      return json(
        { success: false, errors: [{ code: 10000, message: 'secret body echo' }] },
        status,
      )
    }
    const api = createCloudflareApi({ token: 'tok', accountId: 'acct', fetch })
    const { code, output } = await run({ api, fetch: healthReturning(WEB.versionId), attempts: 5 })
    assert.equal(code, 1)
    assert.equal(calls, 1)
    assert.doesNotMatch(output, /次核对未通过/)
    assert.match(output, status === 403 ? /缺少「Workers Scripts Read」权限/ : /令牌无效或已过期/)
    assert.match(output, /排查：Cloudflare API 读取失败/)
    assert.doesNotMatch(output, /secret body echo/)
  })

test('a hung deployment request times out and other API errors are retried', async () => {
  const fetch = (_url, init) =>
    new Promise((_resolve, reject) =>
      init.signal.addEventListener('abort', () => reject(init.signal.reason)),
    )
  const api = createCloudflareApi({ token: 'tok', accountId: 'acct', fetch })
  await assert.rejects(
    api.currentDeployment('web-production', { timeoutMs: 5 }),
    /Worker 部署 列表失败：请求超时/,
  )
  let calls = 0
  const flaky = createCloudflareApi({
    token: 'tok',
    accountId: 'acct',
    fetch: async (input) => {
      calls += 1
      if (calls === 1) return json({ success: false, errors: [{ code: 10001 }] }, 500)
      const name = new URL(input).pathname.split('/').at(-2)
      const id = name === 'web-production' ? WEB.versionId : JOBS.versionId
      return json({
        success: true,
        result: { deployments: [{ id: 'd', versions: [{ version_id: id, percentage: 100 }] }] },
      })
    },
  })
  const { code, output } = await run({ api: flaky, fetch: healthReturning(WEB.versionId) })
  assert.equal(code, 0)
  assert.match(output, /第 1\/3 次核对未通过：jobs：.*HTTP 500/)
})

test('retries stop at the overall deadline even with attempts left', async () => {
  const { api } = fakeApi({
    'web-production': [[WEB.versionId, 100]],
    'jobs-production': [[OLD, 100]],
  })
  let clock = 0
  const { code, output } = await run({
    api,
    fetch: healthReturning(WEB.versionId),
    attempts: 100,
    intervalMs: 10_000,
    timeoutMs: 25_000,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms
    },
  })
  assert.equal(code, 1)
  // 0、10、20 秒各核对一次；再等 10 秒就超过 25 秒总时限
  assert.match(output, /第 3\/100 次核对未通过/)
  assert.doesNotMatch(output, /第 4\/100 次/)
  assert.match(output, /核对已到总时限 25 秒/)
})

for (const [name, jobs] of [
  ['the same upload output', WEB],
  ['only the same Worker name', { workerName: WEB.workerName, versionId: JOBS.versionId }],
  ['only the same version ID', { workerName: JOBS.workerName, versionId: WEB.versionId }],
])
  test(`jobs and web with ${name} are rejected before any query`, async () => {
    const { api, calls } = fakeApi({
      'web-production': [[WEB.versionId, 100]],
      'jobs-production': [[JOBS.versionId, 100]],
    })
    let probes = 0
    const { code, output } = await run({
      api,
      uploads: { jobs, web: WEB },
      fetch: async () => {
        probes += 1
        return json({ workerVersionId: WEB.versionId })
      },
    })
    assert.equal(code, 1)
    assert.equal(calls.length, 0)
    assert.equal(probes, 0)
    assert.match(output, /各 Worker 必须读自己那一步的上传输出/)
  })

test('a hung first query is cut at the 15-second cap even with a longer overall budget', {
  timeout: 5_000,
}, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  let aborted = false
  let attempts = 0
  const fetch = (_url, init) =>
    new Promise((_resolve, reject) => {
      attempts += 1
      init.signal.addEventListener('abort', () => {
        aborted = true
        reject(init.signal.reason)
      })
    })
  const api = createCloudflareApi({
    token: 'tok',
    accountId: 'acct',
    fetch,
    sleep: async () => {},
    now: () => Date.now(),
  })
  // 调用方给 120 秒（总时限剩余），单次仍不超过 15 秒
  const pending = api.currentDeployment('jobs-production', { timeoutMs: 120_000 })
  const settled = pending.then(
    () => 'resolved',
    (error) => error.message,
  )
  const flush = () => new Promise((resolve) => setImmediate(resolve))
  t.mock.timers.tick(14_999)
  await flush()
  assert.equal(aborted, false)
  t.mock.timers.tick(1)
  await flush()
  const cutAt15s = aborted
  // 超时也算没收到响应，会重发；把后两次（以及失败时挂起的请求）放掉
  for (let i = 0; i < 2; i += 1) {
    await flush()
    t.mock.timers.tick(15_000)
  }
  assert.equal(cutAt15s, true, '首笔查询没有在 15 秒时中止')
  assert.match(await settled, /Worker 部署 列表失败：请求超时/)
  assert.equal(attempts, 3)
})

test('once the overall deadline passes no further deployment or health request is sent', async () => {
  let clock = 0
  const paths = []
  let probes = 0
  const fetch = async (input) => {
    paths.push(new URL(input).pathname)
    clock += 200_000 // 第一笔查询就耗尽总时限
    return json({
      success: true,
      result: {
        deployments: [{ id: 'd', versions: [{ version_id: JOBS.versionId, percentage: 100 }] }],
      },
    })
  }
  const api = createCloudflareApi({ token: 'tok', accountId: 'acct', fetch })
  const { code, output } = await run({
    api,
    now: () => clock,
    timeoutMs: 120_000,
    fetch: async () => {
      probes += 1
      return json({ workerVersionId: WEB.versionId })
    },
  })
  assert.equal(code, 1)
  assert.deepEqual(paths, ['/client/v4/accounts/acct/workers/scripts/jobs-production/deployments'])
  assert.equal(probes, 0)
  assert.match(output, /::error::核对已到总时限 120 秒，未完成/)
  assert.match(output, /排查：核对超过总时限/)
})

test('the last deployment query using up the time stops the health request', async () => {
  let clock = 0
  let probes = 0
  const api = {
    currentDeployment: async (name) => {
      // web 是本轮最后一笔部署查询，它耗尽总时限
      if (name === WEB.workerName) clock += 200_000
      const upload = name === WEB.workerName ? WEB : JOBS
      return { versions: [{ versionId: upload.versionId, percentage: 100 }] }
    },
  }
  const { code, output } = await run({
    api,
    now: () => clock,
    timeoutMs: 120_000,
    fetch: async () => {
      probes += 1
      return json({ workerVersionId: WEB.versionId })
    },
  })
  assert.equal(code, 1)
  assert.equal(probes, 0)
  assert.match(output, /::error::核对已到总时限 120 秒，未完成/)
})

test('no request is sent at or after the deadline, whichever clock read crosses it', async () => {
  // 每读一次钟走 1 毫秒：截止时间落在任意两次读钟之间，都不能再发请求，也不能给超过剩余时间的限时
  for (let timeoutMs = 1; timeoutMs <= 12; timeoutMs += 1) {
    let clock = -1
    const now = () => {
      clock += 1
      return clock
    }
    const deadline = timeoutMs // 第一次读钟是 0
    const sent = []
    const api = {
      currentDeployment: async (name, { timeoutMs: limit }) => {
        sent.push({ at: clock, limit })
        return {
          versions: [{ versionId: name === WEB.workerName ? WEB.versionId : OLD, percentage: 100 }],
        }
      },
    }
    await run({
      api,
      now,
      timeoutMs,
      attempts: 100,
      intervalMs: 0,
      fetch: async () => {
        sent.push({ at: clock, limit: 0 })
        return json({ workerVersionId: WEB.versionId })
      },
    })
    for (const request of sent) {
      assert.ok(request.at < deadline, `总时限 ${timeoutMs}：第 ${request.at} 毫秒仍发出请求`)
      assert.ok(request.at + request.limit <= deadline, `总时限 ${timeoutMs}：单次限时超出剩余时间`)
    }
  }
})

test('the CLI rejects a repeated argument with a fix, and both Workers on one file', () => {
  const base = [
    '--jobs',
    'a/jobs.ndjson',
    '--web',
    'a/web.ndjson',
    '--health',
    'https://x/api/health',
  ]
  assert.ok(parseCliArgs(base).values)
  for (const extra of [
    ['--jobs', 'a/web.ndjson'],
    ['--web', 'a/web.ndjson'],
    ['--jobs=a/jobs.ndjson'],
    ['--health', 'https://y/api/health'],
  ]) {
    const { values, error } = parseCliArgs([...base, ...extra])
    assert.equal(values, undefined)
    assert.match(error, /出现了两次：每个参数只写一次/)
  }
  assert.match(
    parseCliArgs(['--jobs', 'a/./web.ndjson', ...base.slice(2)]).error,
    /指向同一份 wrangler 输出文件/,
  )
})

test('an unexpected argument prints only the usage, never the argument itself', () => {
  for (const extra of [['pasted-secret'], ['--pasted-secret'], ['--sha']]) {
    const { error } = parseCliArgs(['--jobs', 'a', '--web', 'b', '--health', 'c', ...extra])
    assert.match(error, /^Usage: /)
    assert.doesNotMatch(error, /pasted-secret/)
  }
})

test('upload files yield the last deploy entry; config detects the binding', () => {
  const text = [
    JSON.stringify({ type: 'wrangler-session', version: 1 }),
    'not json',
    JSON.stringify({ type: 'deploy', worker_name: 'web-production', version_id: OLD }),
    JSON.stringify({ type: 'deploy', worker_name: 'web-production', version_id: WEB.versionId }),
  ].join('\n')
  assert.deepEqual(parseUpload(text, 'web'), WEB)
  assert.throws(() => parseUpload('', 'jobs'), /jobs：wrangler 输出文件里没有部署记录/)
  assert.equal(
    declaresVersionMetadata('{"version_metadata":{"binding":"CF_VERSION_METADATA"}}'),
    true,
  )
  assert.equal(declaresVersionMetadata('{"name":"web-production"}'), false)
  assert.throws(() => declaresVersionMetadata('{"name":'), /不是合法 JSON/)
})

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { parseCliArgs, run, runWrangler } from './deploy-web.mjs'
import {
  checkPlacement,
  databaseRegion,
  PLACEHOLDER_REGION,
  placementRegion,
  placementTable,
} from './placement.mjs'
import { routeCovers } from './release-target.mjs'
import { reportRuntime, verificationScope, verifyActivation } from './verify-activation.mjs'

const NEW = 'a'.repeat(40)
const OLD = 'b'.repeat(40)
const HOST = 'app.acme.dev'
const URL_ = `https://${HOST}`
const MAIN = 'acme-web-production'
const FRONT = 'acme-web-front-production'
const JOBS = 'acme-jobs-production'
const ZONE = 'c'.repeat(32)
const DB_HOST = 'ep-secret-name-123-pooler.us-east-2.aws.neon.tech'
const CREDS = { CLOUDFLARE_API_TOKEN: 'secret-token', CLOUDFLARE_ACCOUNT_ID: 'd'.repeat(32) }
const ROUTES = [{ pattern: HOST, custom_domain: true }]
const EAST = { region: 'aws:us-east-1' }

const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers })

/** 目标检出：源配置、资源解析结果与构建产物。`legacy` 时没有前置文件，域名在 web。 */
function checkout(t, { legacy = false, placement = EAST, main = {}, front = {}, dist = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'deploy-web-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const web = join(root, 'apps', 'web')
  const write = (path, value) => {
    mkdirSync(join(web, path, '..'), { recursive: true })
    writeFileSync(join(web, path), JSON.stringify(value))
  }
  const mainSection = {
    name: MAIN,
    ...(legacy ? { routes: ROUTES } : { placement }),
    hyperdrive: [
      { binding: 'HYPERDRIVE', id: 'hd1' },
      { binding: 'HYPERDRIVE_CACHED', id: 'hd2' },
    ],
    version_metadata: { binding: 'CF_VERSION_METADATA' },
    ...main,
  }
  write('wrangler.deploy.json', { name: 'web', env: { production: mainSection } })
  write('dist/server/wrangler.json', { ...mainSection, ...dist })
  if (!legacy) {
    const frontSection = {
      name: FRONT,
      routes: ROUTES,
      services: [{ binding: 'MAIN', service: MAIN }],
      ...front,
    }
    write('wrangler.front.jsonc', { name: 'web-front', env: { production: frontSection } })
    write('dist/front/wrangler.json', frontSection)
  }
  return root
}

/**
 * 模拟的 Cloudflare 账号与公开网站。`workers` 的每项为 { sha, versionId, front, placement }，
 * front 表示该版本认识前置（会在健康接口回报 front）；wrangler 部署时带 routes 就接管域名，与真实行为一致。
 */
function world({
  owner = null,
  workers = {},
  dns = [],
  routes = [],
  host = DB_HOST,
  deny,
  exposure = {},
} = {}) {
  const state = { owner, workers: structuredClone(workers) }
  const calls = []
  const deploys = []
  const exposed = []
  let sequence = 0
  const ok = (result) => json({ success: true, errors: [], result })
  function health() {
    const entry = state.workers[state.owner]
    if (!entry) return json({}, 522)
    const main = state.owner === FRONT ? state.workers[MAIN] : entry
    if (!main || main.down) return json({ version: main?.sha, db: { status: 'down' } }, 503)
    return json({
      version: main.sha,
      workerVersionId: main.versionId,
      db: { status: 'up', latencyMs: 15 },
      ...(state.owner === FRONT &&
        main.front && { front: { version: entry.sha, workerVersionId: entry.versionId } }),
    })
  }
  async function fetch(input, init = {}) {
    const url = new URL(input)
    if (url.hostname === HOST)
      return url.pathname === '/api/health'
        ? health()
        : new Response('', { status: state.workers[state.owner]?.broken ? 500 : 200 })
    const path = url.pathname.replace('/client/v4', '').replace(/^\/accounts\/[^/]+/, '')
    assert.equal(init.method ?? 'GET', 'GET', '只允许只读请求')
    calls.push(path)
    if (deny?.test(path)) return json({ success: false, errors: [{ code: 10000 }] }, 403)
    const [, name, version] = path.match(/^\/workers\/workers\/([^/]+)(?:\/versions\/(.+))?$/) ?? []
    if (path === '/workers/domains')
      return ok(
        state.owner ? [{ hostname: HOST, service: state.owner, zone_id: ZONE, enabled: true }] : [],
      )
    if (version) return ok({ id: version, placement: state.workers[name].placement })
    if (name)
      return ok({
        references: { domains: state.owner === name ? [{ hostname: HOST }] : [] },
        subdomain: { enabled: false, previews_enabled: false, ...exposure },
      })
    if (path === '/zones')
      return ok(
        url.searchParams.get('name') === 'acme.dev'
          ? [{ id: ZONE, name: 'acme.dev', status: 'active' }]
          : [],
      )
    if (path === `/zones/${ZONE}/dns_records`) return ok(dns)
    if (path === `/zones/${ZONE}/workers/routes`) return ok(routes)
    if (path.startsWith('/hyperdrive/configs/')) return ok({ origin: { host } })
    const script = path.match(/^\/workers\/scripts\/([^/]+)\/deployments$/)?.[1]
    if (script)
      return ok({
        deployments: [
          { id: 'x', versions: [{ version_id: state.workers[script].versionId, percentage: 100 }] },
        ],
      })
    assert.fail(`没有模拟的接口 ${path}`)
  }
  /** `fail` 为要失败的产物路径；`apply` 可改写部署后的 Worker 状态，模拟部署成功但运行异常。 */
  const wrangler =
    ({ fail, apply = {} } = {}) =>
    async ({ root, config, sha, output }) => {
      deploys.push(config.includes('front') ? 'front' : 'web')
      if (fail === config) return 1
      const built = JSON.parse(readFileSync(join(root, 'apps', 'web', config), 'utf8'))
      const structured = !built.routes?.length && built.name === MAIN
      sequence += 1
      const versionId = `version-${sequence}`
      state.workers[built.name] = {
        sha,
        versionId,
        front: structured,
        placement: built.placement?.region ? built.placement : undefined,
        ...apply[config],
      }
      if (built.routes?.length) state.owner = built.name
      if (structured && state.owner === MAIN) exposed.push('新主 Worker 直接面对访客')
      writeFileSync(
        output,
        `${JSON.stringify({ type: 'deploy', worker_name: built.name, version_id: versionId })}\n`,
      )
      return 0
    }
  return { fetch, wrangler, state, calls, deploys, exposed }
}

const oldMain = { sha: OLD, versionId: 'old-main', front: false }
const daily = () => ({
  owner: FRONT,
  workers: {
    [MAIN]: { ...oldMain, front: true },
    [FRONT]: { sha: OLD, versionId: 'old-front' },
  },
})

async function exec(command, root, sim, { fail, apply, ...options } = {}) {
  const lines = []
  const log = (line) => lines.push(line)
  const code = await run({
    argv: [
      command,
      '--env',
      'production',
      '--url',
      URL_,
      ...(command === 'deploy' ? ['--sha', NEW, '--output-dir', root] : []),
    ],
    env: CREDS,
    root,
    fetch: sim.fetch,
    wrangler: sim.wrangler({ fail, apply }),
    wait: {
      health: { intervalMs: 5, timeoutMs: 40, requestTimeoutMs: 1_000 },
      activation: { attempts: 2, intervalMs: 1 },
      serving: { attempts: 2, intervalMs: 1 },
    },
    log,
    error: log,
    ...options,
  })
  const output = lines.join('\n')
  // 任何情形的日志都不得出现主机名、令牌、账号编号
  assert.doesNotMatch(output, /ep-secret|neon\.tech|secret-token|d{32}/)
  return { code, output }
}

test('首次切换：先前置后主 Worker，新主 Worker 从不直接面对访客', async (t) => {
  const root = checkout(t)
  const sim = world({ owner: MAIN, workers: { [MAIN]: oldMain } })
  const checked = await exec('check', root, sim)
  assert.equal(checked.code, 0, checked.output)
  assert.match(checked.output, /首次切换：先部署前置/)
  assert.match(checked.output, /数据库在 aws-us-east-2，主 Worker 放在 aws:us-east-1/)
  assert.deepEqual(sim.deploys, [])
  const { code, output } = await exec('deploy', root, sim)
  assert.equal(code, 0, output)
  assert.deepEqual(sim.deploys, ['front', 'web'])
  assert.deepEqual(sim.exposed, [])
  assert.equal(sim.state.owner, FRONT)
})

test('日常：先主 Worker 后前置，不需要 Zone 与 DNS 读取权限', async (t) => {
  const sim = world({ ...daily(), deny: /^\/zones$|dns_records/ })
  const { code, output } = await exec('deploy', checkout(t), sim)
  assert.equal(code, 0, output)
  assert.match(output, /日常：先部署主 Worker/)
  assert.deepEqual(sim.deploys, ['web', 'front'])
})

test('新项目首次上线：域名没有归属时先主 Worker 后前置', async (t) => {
  const root = checkout(t)
  const sim = world({ dns: [{ type: 'TXT', name: HOST, content: 'x' }] })
  assert.match((await exec('check', root, sim)).output, /首次上线/)
  const { code, output } = await exec('deploy', root, sim)
  assert.equal(code, 0, output)
  assert.deepEqual(sim.deploys, ['web', 'front'])
  assert.equal(sim.state.owner, FRONT)
})

test('旧提交回退：只部署 web 并取回域名，不核对运行位置；之后再次切换仍先前置', async (t) => {
  const sim = world(daily())
  const legacy = checkout(t, { legacy: true })
  const checked = await exec('check', legacy, sim)
  assert.equal(checked.code, 0, checked.output)
  assert.match(checked.output, /旧结构/)
  assert.equal(
    sim.calls.some((path) => path.startsWith('/hyperdrive')),
    false,
  )
  assert.equal((await exec('deploy', legacy, sim)).code, 0)
  assert.deepEqual(sim.deploys, ['web'])
  assert.equal(sim.state.owner, MAIN)
  assert.equal((await exec('deploy', checkout(t), sim)).code, 0)
  assert.deepEqual(sim.deploys, ['web', 'front', 'web'])
  assert.deepEqual(sim.exposed, [])
})

test('旧提交回退：前置改过名时从发布工具的检出认出它', async (t) => {
  const front = 'acme-edge'
  const sim = world({ owner: front, workers: { [front]: { sha: OLD, versionId: 'v' } } })
  const root = checkout(t, { legacy: true })
  assert.equal((await exec('check', root, sim)).code, 1)
  const toolsRoot = checkout(t, { front: { name: front } })
  assert.equal((await exec('check', root, sim, { toolsRoot })).code, 0)
})

test('旧提交没有声明公开域名时停止，不部署拿不回域名的版本', async (t) => {
  const sim = world(daily())
  const { code, output } = await exec(
    'deploy',
    checkout(t, { legacy: true, main: { routes: [] } }),
    sim,
  )
  assert.equal(code, 1)
  assert.match(output, /部署它拿不回域名/)
  assert.deepEqual(sim.deploys, [])
})

test('域名归别的 Worker、已有普通 DNS 记录、被路由截走时停止并写清原因', async (t) => {
  const root = checkout(t)
  const cases = [
    [{ owner: 'other-site' }, /现在归 Worker other-site，不属于本项目/],
    [{ dns: [{ type: 'CNAME', name: HOST, content: 'x' }] }, /已有普通 DNS 记录（CNAME）/],
    [
      { ...daily(), routes: [{ pattern: '*.acme.dev/*', script: 'logger' }] },
      /路由 \*\.acme\.dev\/\* .*交给 Worker logger/,
    ],
  ]
  for (const [options, pattern] of cases)
    for (const command of ['check', 'deploy']) {
      const sim = world(options)
      const { code, output } = await exec(command, root, sim)
      assert.equal(code, 1)
      assert.match(output, pattern)
      assert.deepEqual(sim.deploys, [])
    }
})

test('令牌被拒：指出缺哪项权限，不部署', async (t) => {
  const root = checkout(t)
  for (const [deny, options, permission] of [
    [/^\/workers\/domains/, daily(), /Workers Scripts Read/],
    [/workers\/routes/, daily(), /Workers Routes Read/],
    [/^\/hyperdrive/, daily(), /Hyperdrive Read/],
    [/^\/zones$/, {}, /Zone Read/],
    [/dns_records/, {}, /DNS Read/],
  ]) {
    const sim = world({ ...options, deny })
    const { code, output } = await exec('check', root, sim)
    assert.equal(code, 1)
    assert.match(output, permission)
    assert.match(output, /都没有改动/)
  }
})

test('每条顺序的每一步失败都立即停下，并写明恢复办法', async (t) => {
  const root = checkout(t)
  const front = 'dist/front/wrangler.json'
  const web = 'dist/server/wrangler.json'
  const switching = { owner: MAIN, workers: { [MAIN]: oldMain } }
  for (const [name, options, failure, deploys, pattern] of [
    ['切换时前置部署失败', switching, { fail: front }, ['front'], /主 Worker 没有改动/],
    [
      '切换时前置接管后网站异常',
      switching,
      { apply: { [front]: { broken: true } } },
      ['front'],
      /由旧的 web 取回域名/,
    ],
    ['切换时主 Worker 失败', switching, { fail: web }, ['front', 'web'], /前置已接管域名/],
    ['日常主 Worker 失败', daily(), { fail: web }, ['web'], /前置没有改动/],
    [
      '日常主 Worker 不健康',
      daily(),
      { apply: { [web]: { down: true } } },
      ['web'],
      /前置没有改动/,
    ],
    ['日常前置失败', daily(), { fail: front }, ['web', 'front'], /主 Worker 已是新版本/],
    [
      '前置版本落后',
      daily(),
      { apply: { [front]: { sha: OLD } } },
      ['web', 'front'],
      /前置 Worker 版本不是/,
    ],
    ['首次上线主 Worker 失败', {}, { fail: web }, ['web'], /公开域名还没有启用/],
    ['首次上线前置失败', {}, { fail: front }, ['web', 'front'], /没有公开地址/],
  ]) {
    const sim = world(options)
    const { code, output } = await exec('deploy', root, sim, failure)
    assert.equal(code, 1, name)
    assert.deepEqual(sim.deploys, deploys, name)
    assert.match(output, pattern, name)
  }
})

test('配置或构建产物不对时在部署前停下', async (t) => {
  for (const [options, pattern] of [
    [{ main: { routes: ROUTES } }, /不能有 routes/],
    [{ dist: { routes: ROUTES } }, /会抢走前置的域名/],
    [{ dist: { name: 'acme-web-staging' } }, /核对 CLOUDFLARE_ENV/],
    [{ dist: { placement: { mode: 'off' } } }, /运行位置与配置不同/],
    [{ front: { routes: [] } }, /没有公开域名/],
    [{ front: { services: [{ binding: 'MAIN', service: 'web-staging' }] } }, /应为 acme-web-prod/],
  ]) {
    const sim = world(daily())
    const { code, output } = await exec('deploy', checkout(t, options), sim)
    assert.equal(code, 1)
    assert.match(output, pattern)
    assert.deepEqual(sim.deploys, [])
  }
})

test('运行位置：与数据库不符、对照表缺地区、占位、漏写、认不出主机时停止', async (t) => {
  const west = 'ep-secret-x.c-2.us-west-2.aws.neon.tech'
  const table = { ...placementTable(), environments: { production: 'aws-us-east-2' } }
  for (const [placement, options, extra, code, pattern] of [
    [{ region: 'aws:us-east-2' }, {}, {}, 1, /应放在 aws:us-east-1.*写的是 aws:us-east-2/],
    [EAST, { host: west }, {}, 1, /数据库在 aws-us-west-2.*没有这个地区的实测结果/],
    [{ region: PLACEHOLDER_REGION }, {}, {}, 1, /还是占位值.*aws:us-east-1/],
    [null, {}, {}, 1, /没有写 placement/],
    [{ mode: 'smart' }, {}, {}, 1, /只能写/],
    [EAST, { host: 'secret-token.db.internal' }, {}, 1, /认不出.*environments 写上 "production"/],
    [EAST, { host: 'secret-token.db.internal' }, { table }, 0, /与实测对照表一致/],
    [{ mode: 'off' }, { deny: /^\/hyperdrive/ }, {}, 0, /跳过地区比较/],
  ]) {
    const result = await exec(
      'check',
      checkout(t, { placement }),
      world({ ...daily(), ...options }),
      extra,
    )
    assert.equal(result.code, code, result.output)
    assert.match(result.output, pattern)
  }
})

test('地区识别、路由覆盖与放置写法', () => {
  assert.equal(databaseRegion(DB_HOST), 'aws-us-east-2')
  assert.equal(databaseRegion('ep-x.c-3.eu-central-1.aws.neon.tech'), 'aws-eu-central-1')
  assert.equal(databaseRegion('db.example.com'), null)
  assert.match(
    checkPlacement({
      placement: EAST,
      hosts: [DB_HOST, 'ep-x.us-west-2.aws.neon.tech'],
      environment: 'staging',
    }).problem,
    /不同地区/,
  )
  assert.equal(placementRegion(undefined), 'off')
  assert.equal(placementRegion({ mode: 'targeted', target: [{ region: 'aws:x' }] }), 'aws:x')
  assert.equal(placementRegion({ mode: 'smart' }), null)
  assert.equal(routeCovers('app.acme.dev/blog/*', HOST), true)
  assert.equal(routeCovers('https://*acme.dev/*', HOST), true)
  assert.equal(routeCovers('acme.dev/*', HOST), false)
  assert.equal(routeCovers('*.app.acme.dev/*', HOST), false)
  for (const entry of Object.values(placementTable().databases)) {
    assert.match(entry.region, /^(aws|gcp|azure):[a-z0-9-]+$/)
    assert.ok(entry.colos.length && entry.colos.every((colo) => /^[A-Z]{3}$/.test(colo)))
    assert.ok(entry.queryMs > 0)
    assert.match(entry.measuredOn, /^\d{4}-\d{2}-\d{2}$/)
  }
})

test('命令行：缺参数、地址写法不对、重复命令都报用法', () => {
  const base = ['--env', 'staging', '--url', URL_]
  assert.equal(parseCliArgs(['check', ...base]).command, 'check')
  for (const args of [
    base,
    ['check', '--env', 'staging'],
    ['check', '--env', 'staging', '--url', `${URL_}/`],
    ['deploy', ...base],
    ['deploy', ...base, '--sha', 'abc', '--output-dir', '/tmp'],
    ['check', ...base, '--force'],
  ])
    assert.ok(parseCliArgs(args).error)
})

test('wrangler 的输出去掉令牌与账号编号，部署命令不重新打包', async () => {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  })
  let args
  const lines = []
  const done = runWrangler({
    root: '/repo',
    config: 'dist/front/wrangler.json',
    sha: NEW,
    output: '/tmp/out',
    env: CREDS,
    log: (line) => lines.push(line),
    spawn: (_command, list) => {
      args = list
      return child
    },
  })
  child.stdout.end(`R2_ACCOUNT_ID ${CREDS.CLOUDFLARE_ACCOUNT_ID}\n`)
  child.stderr.end('bad secret-token\n')
  await new Promise((resolve) => setImmediate(resolve))
  child.emit('close', 3)
  assert.equal(await done, 3)
  assert.deepEqual(lines.sort(), ['R2_ACCOUNT_ID ***', 'bad ***'])
  assert.ok(args.includes('--no-bundle') && args.includes('--no-x-provision'))
})

/** 发布完成后的核对：三个 Worker、域名、公开地址与运行位置。 */
async function verifyLive(t, change = () => {}, exposure) {
  const root = checkout(t)
  const sim = world({ ...daily(), exposure })
  assert.equal((await exec('deploy', root, sim)).code, 0)
  sim.state.workers[JOBS] = { versionId: 'jobs-1' }
  writeFileSync(
    join(root, 'jobs.ndjson'),
    `${JSON.stringify({ type: 'deploy', worker_name: JOBS, version_id: 'jobs-1' })}\n`,
  )
  change(sim)
  const { createCloudflareApi } = await import('./cloudflare-api.mjs')
  const lines = []
  const code = await verifyActivation({
    api: createCloudflareApi({
      token: CREDS.CLOUDFLARE_API_TOKEN,
      accountId: CREDS.CLOUDFLARE_ACCOUNT_ID,
      fetch: sim.fetch,
    }),
    healthUrl: `${URL_}/api/health`,
    attempts: 2,
    intervalMs: 1,
    fetch: sim.fetch,
    write: (line) => lines.push(line),
    ...(await verificationScope({
      root,
      jobs: join(root, 'jobs.ndjson'),
      web: join(root, 'wrangler-web.ndjson'),
      front: join(root, 'wrangler-front.ndjson'),
    })),
  })
  return { code, output: lines.join('\n') }
}

test('发布后核对：全部一致时通过；任一项不符时失败并指出是哪一项', async (t) => {
  const good = await verifyLive(t)
  assert.equal(good.code, 0, good.output)
  assert.match(good.output, new RegExp(`域名 ${HOST} 归 ${FRONT}`))
  for (const [change, exposure, pattern] of [
    [(sim) => (sim.state.owner = MAIN), undefined, /应归 acme-web-front-production，现在归 acme-w/],
    [undefined, { enabled: true }, /workers\.dev 地址没有关闭/],
    [undefined, { previews_enabled: true }, /版本预览地址没有关闭/],
    [undefined, { enabled: undefined }, /workers\.dev 地址没有关闭/],
    [
      (sim) => (sim.state.workers[MAIN].placement = undefined),
      undefined,
      /线上 off，配置 aws:us-east-1/,
    ],
    [
      (sim) => (sim.state.workers[FRONT].versionId = 'other'),
      undefined,
      /前置 Worker 版本 other 与控制面/,
    ],
  ]) {
    const { code, output } = await verifyLive(t, change, exposure)
    assert.equal(code, 1)
    assert.match(output, pattern)
  }
})

test('核对范围取自目标提交：有前置时漏写 --front 报错，旧提交忽略它并核对域名回到 web', async (t) => {
  const upload = (root, name, worker) => {
    const path = join(root, `${name}.ndjson`)
    writeFileSync(path, JSON.stringify({ type: 'deploy', worker_name: worker, version_id: name }))
    return path
  }
  const files = (root) => ({
    root,
    jobs: upload(root, 'jobs', JOBS),
    web: upload(root, 'web', MAIN),
    'web-config': join(root, 'apps/web/dist/server/wrangler.json'),
  })
  await assert.rejects(verificationScope(files(checkout(t))), /必须给 --front/)
  const scope = await verificationScope({
    ...files(checkout(t, { legacy: true })),
    front: '/不存在',
  })
  assert.deepEqual(Object.keys(scope.uploads), ['jobs', 'web'])
  assert.deepEqual(scope.domains, [HOST])
  assert.equal(scope.placement, undefined)
})

test('运行报告：机房与耗时正常时不警告；响应头缺失、机房或耗时偏离只警告', async () => {
  const report = (header, latencyMs, region = EAST.region) =>
    reportRuntime({
      healthUrl: `${URL_}/api/health`,
      region,
      fetch: async () => json({ db: { latencyMs } }, 200, header ? { 'cf-placement': header } : {}),
    })
  assert.deepEqual(await report('remote-IAD', 15), [
    '主 Worker 运行位置：aws:us-east-1；实际机房：IAD；查库中位数：15 ms（5 次）',
  ])
  assert.match((await report(null, 15)).join('\n'), /::warning::公开响应没有 cf-placement/)
  assert.match((await report('local-ORD', 15)).join('\n'), /::warning::主 Worker 在 ORD 执行/)
  assert.match((await report('remote-IAD', 95)).join('\n'), /::warning::查库中位数 95 ms/)
  assert.equal((await report(null, 95, 'off')).length, 1)
})

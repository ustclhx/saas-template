import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { DEMO_MARKER } from '../../apps/web/scripts/check-demo-artifact.mjs'
import { OAUTH_CREDENTIALS } from '../../apps/web/src/features/auth/options.ts'
import { FRONT_COMMIT_HEADER as WORKER_FRONT_COMMIT_HEADER } from '../../apps/web/src/server/front-version.ts'
import { createCloudflareApi } from './cloudflare-api.mjs'
import { parseCliArgs, run, runWrangler } from './deploy-web.mjs'
import { OAUTH_SECRETS } from './oauth-secrets.mjs'
import {
  checkPlacement,
  configuredRegion,
  databaseRegion,
  PLACEHOLDER_REGION,
  placementRegion,
  placementTable,
} from './placement.mjs'
import { FRONT_COMMIT_HEADER, releaseOrder, routeCovers } from './release-target.mjs'
import { reportRuntime, verificationScope, verifyActivation } from './verify-activation.mjs'

const NEW = 'a'.repeat(40)
const OLD = 'b'.repeat(40)
const HOST = 'app.acme.dev'
const WWW = 'www.acme.dev'
const URL_ = `https://${HOST}`
const MAIN = 'acme-web-production'
const FRONT = 'acme-web-front-production'
const JOBS = 'acme-jobs-production'
const LIMITER = 'acme-web-limiter-production'
const COUNTER = { name: 'RATE_LIMITER', class_name: 'RateLimitCounter', script_name: LIMITER }
const ZONE = 'c'.repeat(32)
const DB_HOST = 'ep-secret-name-123-pooler.us-east-2.aws.neon.tech'
const CREDS = { CLOUDFLARE_API_TOKEN: 'secret-token', CLOUDFLARE_ACCOUNT_ID: 'd'.repeat(32) }
const custom = (...hosts) => hosts.map((pattern) => ({ pattern, custom_domain: true }))
const ROUTES = custom(HOST, WWW)
const EAST = { region: 'aws:us-east-1' }
const OFF = { mode: 'off' }
const PRIVATE = { workers_dev: false, preview_urls: false }
const FRONT_DIST = 'dist/front/wrangler.json'
const MAIN_DIST = 'dist/server/wrangler.json'
const LIMITER_DIST = 'dist/limiter/wrangler.json'
const version = (number) => `00000000-0000-4000-8000-${String(number).padStart(12, '0')}`

const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers })

/** 目标检出：源配置、资源解析结果与构建产物。`legacy` 时没有前置文件，域名在 web；`limiter` 为真时带计数 Worker，否则为还没有它的旧提交。 */
function checkout(
  t,
  {
    legacy = false,
    placement = EAST,
    top = {},
    main = {},
    front = {},
    dist = {},
    frontDist = {},
    oauth = [],
    limiter = false,
    limiterDist = {},
    jobs = {},
    jobsTop = {},
    jobsSource = { env: { production: { name: JOBS } } },
    jobsEntry = true,
    files = {},
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), 'deploy-web-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const web = join(root, 'apps', 'web')
  const write = (path, value) => {
    mkdirSync(join(web, path, '..'), { recursive: true })
    writeFileSync(join(web, path), JSON.stringify(value))
  }
  const mainSection = {
    name: MAIN,
    ...(legacy ? { routes: ROUTES } : { placement, ...PRIVATE }),
    hyperdrive: [
      { binding: 'HYPERDRIVE', id: 'hd1' },
      { binding: 'HYPERDRIVE_CACHED', id: 'hd2' },
    ],
    version_metadata: { binding: 'CF_VERSION_METADATA' },
    ...(limiter && { durable_objects: { bindings: [COUNTER] } }),
    ...main,
  }
  writeFileSync(
    join(root, 'template.config.ts'),
    `export default ${JSON.stringify({ auth: { oauth } })}\n`,
  )
  write('wrangler.deploy.json', { name: 'web', ...top, env: { production: mainSection } })
  write(MAIN_DIST, { ...mainSection, ...dist })
  if (limiter) {
    write('wrangler.limiter.jsonc', { name: 'x', env: { production: { name: LIMITER } } })
    write(LIMITER_DIST, { name: LIMITER, ...limiterDist })
  }
  if (!legacy) {
    const frontSection = {
      name: FRONT,
      routes: ROUTES,
      services: [{ binding: 'MAIN', service: MAIN }],
      ...front,
    }
    write('wrangler.front.jsonc', { name: 'web-front', env: { production: frontSection } })
    write(FRONT_DIST, { ...frontSection, ...frontDist })
  }
  write('../jobs/wrangler.jsonc', jobsSource)
  write('../jobs/wrangler.deploy.json', {
    ...jobsTop,
    env: { production: { name: JOBS, ...jobs } },
  })
  if (jobsEntry) write('../jobs/dist/index.js', '')
  for (const [path, text] of Object.entries(files)) write(join('dist', path), text)
  return root
}

const oldMain = { sha: OLD, versionId: version(901), legacy: true }
const newMain = { sha: OLD, versionId: version(902) }
const oldFront = { sha: OLD, versionId: version(903) }
const at = (owner, serves = owner, enabled = true) => ({ owner, serves, enabled })

/** 切换前：两个域名都归旧主 Worker，由它自己做 www 跳转 */
const before = () => ({
  domains: { [HOST]: at(MAIN), [WWW]: at(MAIN) },
  workers: { [MAIN]: oldMain },
})
/** 日常：两个域名都归前置 */
const daily = () => ({
  domains: { [HOST]: at(FRONT), [WWW]: at(FRONT) },
  workers: { [MAIN]: newMain, [FRONT]: oldFront },
})

/**
 * 模拟的 Cloudflare 账号与公开网站。每个域名分开记录控制面归属 `owner` 与边缘上实际回应的 `serves`，两者可以不同。
 * `workers` 每项 { sha, versionId, legacy, placement, down, crashed }：legacy 为旧结构的主 Worker（自己做闸门，不认识前置），
 * down 为数据库不可用，crashed 为脚本起不来，gateBroken 为前置的项目闸门抛错（前置回 500，不带标识）。`lag` 列出部署后边缘迟迟不切的域名；`onRead(path, state)` 在每次只读请求前调用。
 */
function world({
  domains = {},
  workers = {},
  secrets = [],
  dns = [],
  routes = [],
  zone = {},
  host = DB_HOST,
  deny,
  lag = [],
  subdomain = {},
  health = {},
  onRead = () => {},
  reply = () => undefined,
  respond = (_hostname, response) => response,
} = {}) {
  const state = {
    domains: structuredClone(domains),
    workers: structuredClone(workers),
    routes: [...routes],
    lag,
  }
  const calls = []
  const deploys = []
  const exposed = []
  const probes = new Set()
  let sequence = 0
  const ok = (result, info) =>
    json({ success: true, errors: [], result, ...(info && { result_info: info }) })
  const paged = (result) =>
    ok(result, { page: 1, per_page: 20, total_count: result.length, total_pages: 1 })
  // 域名接口的真实返回：没有 total_pages，空结果的 per_page 是 0（2026-12-28 核对）
  const domainPage = (result) =>
    ok(result, {
      page: 1,
      per_page: result.length && 100,
      count: result.length,
      total_count: result.length,
    })

  function healthOf(hostname) {
    const name = state.domains[hostname]?.serves
    const entry = state.workers[name]
    if (!entry || entry.crashed || entry.gateBroken) return json({}, 500)
    const viaFront = name === FRONT
    const mark = viaFront ? { 'x-front-commit': entry.sha } : {}
    // 闸门在前置和旧主 Worker 里都有：www 跳到主域同一地址
    if (hostname !== HOST && (viaFront || entry.legacy))
      return new Response(null, {
        status: 301,
        headers: { ...mark, location: `${URL_}/api/health` },
      })
    const main = viaFront ? state.workers[MAIN] : entry
    if (!main || main.crashed) return json({}, 503, mark)
    return json(
      {
        version: main.sha,
        workerVersionId: main.versionId,
        db: { status: main.down ? 'down' : 'up', latencyMs: 15 },
        ...(viaFront &&
          !main.legacy && { front: { version: entry.sha, workerVersionId: entry.versionId } }),
        ...health,
      },
      main.down ? 503 : 200,
      mark,
    )
  }

  async function fetch(input, init = {}) {
    const url = new URL(input)
    if (url.hostname !== 'api.cloudflare.com') {
      if (url.search) {
        assert.equal(probes.has(url.search), false, '每次探测要换查询参数')
        probes.add(url.search)
      }
      return respond(url.hostname, healthOf(url.hostname))
    }
    const path = url.pathname.replace('/client/v4', '').replace(/^\/accounts\/[^/]+/, '')
    assert.equal(init.method ?? 'GET', 'GET', '只允许只读请求')
    assert.ok(init.signal, `${path} 没有时限`)
    calls.push(path)
    onRead(path, state)
    if (deny?.test(path)) return json({ success: false, errors: [{ code: 10000 }] }, 403)
    const custom = reply(path, url)
    if (custom) return custom
    const [, name, versionId] =
      path.match(/^\/workers\/workers\/([^/]+)(?:\/versions\/(.+))?$/) ?? []
    if (path === '/workers/domains')
      return domainPage(
        Object.entries(state.domains)
          .filter(
            ([hostname, item]) =>
              item.owner &&
              hostname === (url.searchParams.get('hostname') ?? hostname) &&
              item.owner === (url.searchParams.get('service') ?? item.owner),
          )
          .map(([hostname, item]) => ({
            hostname,
            service: item.owner,
            zone_id: ZONE,
            enabled: item.enabled,
          })),
      )
    if (versionId)
      return ok({
        id: versionId,
        placement: state.workers[name].placement,
        bindings: state.workers[name].bindings,
      })
    if (name)
      return state.workers[name]
        ? ok({ subdomain: { enabled: false, previews_enabled: false, ...subdomain } })
        : json({ success: false, errors: [{ code: 10007 }] }, 404)
    if (path === '/zones') {
      assert.equal(url.searchParams.get('account.id'), CREDS.CLOUDFLARE_ACCOUNT_ID)
      return paged(
        url.searchParams.get('name') === 'acme.dev'
          ? [
              {
                id: ZONE,
                name: 'acme.dev',
                status: 'active',
                account: { id: CREDS.CLOUDFLARE_ACCOUNT_ID },
                ...zone,
              },
            ]
          : [],
      )
    }
    if (path === `/zones/${ZONE}/dns_records`)
      return paged(dns.filter((item) => item.name === url.searchParams.get('name.exact')))
    if (path === `/zones/${ZONE}/workers/routes`) return ok(state.routes)
    const secretsOf = path.match(/^\/workers\/scripts\/([^/]+)\/secrets$/)?.[1]
    if (secretsOf)
      return state.workers[secretsOf]
        ? ok(secrets.map((name) => ({ name, type: 'secret_text' })))
        : json({ success: false, errors: [{ code: 10007 }] }, 404)
    if (path.startsWith('/hyperdrive/configs/')) return ok({ origin: { host } })
    const script = path.match(/^\/workers\/scripts\/([^/]+)\/deployments$/)?.[1]
    if (script)
      return ok({
        deployments: [
          {
            id: 'x',
            versions: (state.workers[script].split ?? [state.workers[script].versionId]).map(
              (version_id, _index, all) => ({ version_id, percentage: 100 / all.length }),
            ),
          },
        ].slice(state.workers[script].undeployed ? 1 : 0),
      })
    assert.fail(`没有模拟的接口 ${path}`)
  }

  /**
   * 代替 wrangler。`fail` 写入前失败，`failAfter` 写入生效但命令报错，`hang` 写入生效后超时，都是产物路径；
   * `apply` 改写部署后的 Worker 状态，`onDeploy(产物, state)` 在写入后调用。带 routes 的部署会接管域名，与真实行为一致。
   */
  const wrangler =
    ({ fail, failAfter, hang, apply = {}, onDeploy = () => {} } = {}) =>
    async ({ root, config, sha, output }) => {
      deploys.push({ [FRONT_DIST]: 'front', [LIMITER_DIST]: 'limiter' }[config] ?? 'web')
      if (fail === config) return { code: 1, codes: ['10023'], timedOut: false }
      const built = JSON.parse(readFileSync(join(root, 'apps', 'web', config), 'utf8'))
      const legacy = built.name === MAIN && Boolean(built.routes?.length)
      sequence += 1
      state.workers[built.name] = {
        sha,
        versionId: version(sequence),
        legacy,
        placement: built.placement?.region ? built.placement : undefined,
        ...apply[config],
      }
      for (const { pattern } of built.routes ?? []) {
        const serves = state.lag.includes(pattern) ? state.domains[pattern]?.serves : built.name
        state.domains[pattern] = at(built.name, serves)
      }
      if (config === MAIN_DIST && !legacy)
        for (const [hostname, item] of Object.entries(state.domains))
          if (item.serves === MAIN) exposed.push(hostname)
      onDeploy(config, state)
      writeFileSync(
        output,
        `${JSON.stringify({ type: 'deploy', worker_name: built.name, version_id: state.workers[built.name].versionId })}\n`,
      )
      return { code: failAfter === config ? 1 : 0, codes: [], timedOut: hang === config }
    }
  return { fetch, wrangler, state, calls, deploys, exposed }
}

async function exec(command, root, sim, failure = {}, options = {}) {
  const lines = []
  const log = (line) => lines.push(line)
  sim.deploys.length = 0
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
    wrangler: sim.wrangler(failure),
    wait: {
      health: { intervalMs: 5, timeoutMs: 40, requestTimeoutMs: 1_000 },
      activation: { attempts: 2, intervalMs: 1 },
      served: { attempts: 4, intervalMs: 1 },
    },
    log,
    error: log,
    ...options,
  })
  const output = lines.join('\n')
  // 任何情形的日志都不得出现主机名、令牌、账号编号
  assert.doesNotMatch(output, /ep-secret|neon\.tech|secret-token|d{32}/)
  // 任何情形下新主 Worker 都不直接面对访客
  assert.deepEqual(sim.exposed, [])
  return { code, output, deploys: [...sim.deploys] }
}

test('发布脚本读的响应头就是前置 Worker 写的那个', () => {
  assert.equal(FRONT_COMMIT_HEADER, WORKER_FRONT_COMMIT_HEADER)
})

test('顺序判定表：逐行', () => {
  const front = { owner: 'front', enabled: true, proven: true }
  const main = { owner: 'main', enabled: true, proven: false }
  const none = { owner: null, enabled: false, proven: false }
  for (const [mainExists, domains, order, mainServing = false] of [
    [false, [none, none], 'first'],
    [false, [front, front], 'first'],
    [true, [none, none], 'first'],
    [true, [main, main], 'switch'],
    [true, [front, main], 'switch'],
    [true, [none, main], 'switch'],
    [true, [front, front], 'daily'],
    [true, [front, { ...front, enabled: false }], 'repair'],
    [true, [front, { ...front, proven: false }], 'repair'],
    [true, [front, none], 'repair'],
    // 公开地址还在对外服务：只有域名都没有归属时才停，已归主 Worker 或前置的照旧
    [true, [none, none], 'blocked', true],
    [true, [none, main], 'switch', true],
    [true, [front, front], 'daily', true],
    [true, [front, none], 'repair', true],
  ])
    assert.equal(
      releaseOrder({ mainExists, mainServing, domains }),
      order,
      JSON.stringify([mainExists, domains, mainServing]),
    )
})

test('旧主 Worker 还靠自己的公开地址服务、固定域名没有归属：迁移前停下，说明先发布什么', async (t) => {
  const kv = { type: 'kv_namespace', name: 'CACHE' }
  const secret = { type: 'secret_text', name: 'GOOGLE_CLIENT_ID' }
  const exposed = { enabled: true }
  const root = checkout(t)
  for (const [worker, subdomain] of [
    [{ bindings: [kv, secret] }, exposed],
    [{ bindings: [kv] }, { previews_enabled: true }],
    // 接口没给绑定：认不出是不是空的，按在服务处理
    [{}, exposed],
    // 分流中的两个版本，读到的绑定都不是空壳
    [{ bindings: [kv], split: [version(1), version(2)] }, exposed],
    // 地址开着却读不到当前部署或版本：可能是还没部署过的版本在用预览地址，同样按在服务处理
    [{ undeployed: true }, exposed],
    [{ bindings: [secret], split: [] }, exposed],
  ])
    for (const command of ['check', 'deploy']) {
      const sim = world({ workers: { [MAIN]: { ...oldMain, ...worker } }, subdomain })
      const { code, output, deploys } = await exec(command, root, sim)
      assert.equal(code, 1, output)
      assert.deepEqual(deploys, [])
      assert.match(output, /acme-web-production 还在用.*公开地址.*旧结构.*固定域名/)
    }
})

test('只为录入密钥建的空 Worker、公开地址都关着的：仍按首次上线走', async (t) => {
  const secret = { type: 'secret_text', name: 'GOOGLE_CLIENT_ID' }
  const kv = { type: 'kv_namespace', name: 'CACHE' }
  const root = checkout(t)
  for (const [worker, subdomain] of [
    [{ bindings: [secret] }, { enabled: true, previews_enabled: true }],
    [{ bindings: [] }, { enabled: true }],
    [{ undeployed: true }, {}],
    [{ bindings: [kv] }, {}],
  ]) {
    const sim = world({ workers: { [MAIN]: { ...newMain, ...worker } }, subdomain })
    const { code, output } = await exec('check', root, sim)
    assert.equal(code, 0, output)
    assert.match(output, /首次上线/)
  }
})

test('首次切换：先前置后主 Worker，逐域确认', async (t) => {
  const root = checkout(t, { placement: OFF })
  const sim = world(before())
  const checked = await exec('check', root, sim)
  assert.equal(checked.code, 0, checked.output)
  assert.match(checked.output, /首次切换：.*先部署前置/)
  assert.deepEqual(checked.deploys, [])
  const { code, output, deploys } = await exec('deploy', root, sim)
  assert.equal(code, 0, output)
  assert.deepEqual(deploys, ['front', 'web'])
  assert.deepEqual(Object.values(sim.state.domains), [at(FRONT), at(FRONT)])
})

test('首次切换不能同时打开运行位置；切换之后、首次上线与退回旧结构不拦', async (t) => {
  // 只切了一部分也算没切完
  const partly = { ...daily(), domains: { [HOST]: at(FRONT), [WWW]: at(MAIN) } }
  for (const state of [before(), partly]) {
    const { code, output } = await exec('check', checkout(t), world(state))
    assert.equal(code, 1)
    assert.match(output, /首次切换不能同时打开运行位置.*"mode": "off"/)
    assert.match(output, /数据库与线上 Worker 都没有改动/)
  }
  for (const [options, state] of [
    [{}, daily()],
    [{}, {}],
    [{ legacy: true }, daily()],
    [{ legacy: true }, before()],
  ]) {
    const { code, output } = await exec('check', checkout(t, options), world(state))
    assert.equal(code, 0, output)
  }
})

test('日常核对通过、构建期间域名回到旧主 Worker：deploy 在部署任何网站程序之前停下；关掉运行位置或退回旧结构可以发布', async (t) => {
  const root = checkout(t, { limiter: true })
  const sim = world(daily())
  const checked = await exec('check', root, sim)
  assert.equal(checked.code, 0, checked.output)
  assert.match(checked.output, /日常：/)
  // 另一次旧结构发布或手工恢复把域名交还旧主 Worker；只还回一个域名也算
  for (const hosts of [[WWW], [HOST, WWW]]) {
    for (const host of hosts) sim.state.domains[host] = at(MAIN)
    sim.state.workers[MAIN] = oldMain
    const stopped = await exec('deploy', root, sim)
    assert.equal(stopped.code, 1)
    assert.deepEqual(stopped.deploys, [])
    assert.match(stopped.output, /首次切换不能同时打开运行位置.*"mode": "off".*发布一次/)
    assert.match(stopped.output, /各 Worker 都没有部署；数据库迁移与 jobs 若已执行/)
  }
  const back = world(structuredClone(sim.state))
  assert.equal((await exec('deploy', checkout(t, { legacy: true }), back)).code, 0)
  const closed = checkout(t, { limiter: true, placement: OFF })
  // 切换中断后重跑：域名已归前置，不论写没写地区都接着走
  const interrupted = await exec('deploy', closed, sim, { failAfter: FRONT_DIST })
  assert.equal(interrupted.code, 1)
  assert.deepEqual(interrupted.deploys, ['limiter', 'front'])
  const region = world(structuredClone(sim.state))
  for (const [target, state] of [
    [closed, sim],
    [root, region],
  ]) {
    const done = await exec('deploy', target, state)
    assert.equal(done.code, 0, done.output)
  }
})

test('主域已切、www 仍由旧主跳到主域：停下说明是哪个域名和三种可能；边缘切完后重跑走完', async (t) => {
  const root = checkout(t, { placement: OFF })
  const sim = world({ ...before(), lag: [WWW] })
  const first = await exec('deploy', root, sim)
  assert.equal(first.code, 1)
  assert.deepEqual(first.deploys, ['front'])
  assert.match(
    first.output,
    /域名 www\.acme\.dev 的响应没有前置标识.*稍后重跑.*前置自身出错.*跳转规则/,
  )
  assert.doesNotMatch(first.output, /域名 app\.acme\.dev 的响应没有/)
  assert.match(first.output, /重跑本次发布即可继续/)
  // 控制面已显示两个域名都归前置，但 www 证明不了：重跑仍先前置，不会当成日常
  const again = await exec('deploy', root, sim)
  assert.equal(again.code, 1)
  assert.match(again.output, /还没有接住全部域名/)
  assert.deepEqual(again.deploys, ['front'])
  sim.state.lag = []
  sim.state.domains[WWW].serves = FRONT
  const done = await exec('deploy', root, sim)
  assert.equal(done.code, 0, done.output)
})

test('日常：先主 Worker 后前置，不需要 Zone 与 DNS 读取权限', async (t) => {
  const sim = world({ ...daily(), deny: /^\/zones$|dns_records/ })
  const { code, output, deploys } = await exec('deploy', checkout(t), sim)
  assert.equal(code, 0, output)
  assert.match(output, /日常：先部署主 Worker/)
  assert.deepEqual(deploys, ['web', 'front'])
})

test('主 Worker 坏了：健康接口 503 时日常发布照样先修主 Worker', async (t) => {
  for (const broken of [{ down: true }, { crashed: true }]) {
    const sim = world(daily())
    Object.assign(sim.state.workers[MAIN], broken)
    const { code, output, deploys } = await exec('deploy', checkout(t), sim)
    assert.equal(code, 0, output)
    assert.deepEqual(deploys, ['web', 'front'])
  }
})

test('前置坏了、域名停用、只加了新域名：先前置后主 Worker，不要求主 Worker 健康', async (t) => {
  for (const change of [
    (state) => (state.workers[FRONT].crashed = true),
    (state) => (state.workers[FRONT].gateBroken = true),
    (state) => (state.domains[WWW].enabled = false),
    (state) => delete state.domains[WWW],
  ]) {
    const sim = world(daily())
    change(sim.state)
    sim.state.workers[MAIN].down = true
    const { code, output, deploys } = await exec('deploy', checkout(t), sim)
    assert.equal(code, 0, output)
    assert.deepEqual(deploys, ['front', 'web'])
  }
})

test('日常换上的前置闸门抛错：重跑先部署前置并走完，不会反复只更新主 Worker', async (t) => {
  const root = checkout(t)
  const sim = world(daily())
  const broken = { apply: { [FRONT_DIST]: { gateBroken: true } } }
  assert.deepEqual((await exec('deploy', root, sim, broken)).deploys, ['web', 'front'])
  const fixed = await exec('deploy', root, sim)
  assert.equal(fixed.code, 0, fixed.output)
  assert.deepEqual(fixed.deploys, ['front', 'web'])
})

test('首次上线：域名没有归属，或主 Worker 不存在时，先主 Worker 后前置', async (t) => {
  const root = checkout(t)
  const sim = world({ dns: [{ type: 'TXT', name: HOST, content: 'x' }] })
  assert.match((await exec('check', root, sim)).output, /首次上线/)
  const { code, output, deploys } = await exec('deploy', root, sim)
  assert.equal(code, 0, output)
  assert.deepEqual(deploys, ['web', 'front'])
  const lost = world(daily())
  delete lost.state.workers[MAIN]
  assert.deepEqual((await exec('deploy', root, lost)).deploys, ['web', 'front'])
})

test('每一步失败、写入后报错或超时都立即停下；原样重跑都能走完', async (t) => {
  const root = checkout(t, { placement: OFF })
  for (const [name, options, failure, deploys, pattern] of [
    [
      '切换时前置失败',
      before(),
      { fail: FRONT_DIST },
      ['front'],
      /错误码 10023.*\n.*主 Worker 没有改动/,
    ],
    [
      '切换时前置写入后报错',
      before(),
      { failAfter: FRONT_DIST },
      ['front'],
      /可能已部分或全部归前置/,
    ],
    ['切换时前置写入后超时', before(), { hang: FRONT_DIST }, ['front'], /超时或被中断，已终止/],
    [
      '切换后前置起不来',
      before(),
      { apply: { [FRONT_DIST]: { crashed: true } } },
      ['front'],
      /没有前置标识/,
    ],
    [
      '日常换上的前置闸门抛错',
      daily(),
      { apply: { [FRONT_DIST]: { gateBroken: true } } },
      ['web', 'front'],
      /没有前置标识.*前置自身出错/,
    ],
    ['切换时主 Worker 失败', before(), { fail: MAIN_DIST }, ['front', 'web'], /域名已归前置/],
    ['切换时主 Worker 写入后超时', before(), { hang: MAIN_DIST }, ['front', 'web'], /已是新版本/],
    ['日常主 Worker 失败', daily(), { fail: MAIN_DIST }, ['web'], /前置没有改动/],
    ['日常主 Worker 写入后报错', daily(), { failAfter: MAIN_DIST }, ['web'], /前置没有改动/],
    [
      '日常主 Worker 不健康',
      daily(),
      { apply: { [MAIN_DIST]: { down: true } } },
      ['web'],
      /前置没有改动/,
    ],
    ['日常前置失败', daily(), { fail: FRONT_DIST }, ['web', 'front'], /主 Worker 已是新版本/],
    [
      '前置版本落后',
      daily(),
      { apply: { [FRONT_DIST]: { sha: OLD } } },
      ['web', 'front'],
      /前置还不是本次提交（现在是 b{40}）/,
    ],
    ['首次上线主 Worker 失败', {}, { fail: MAIN_DIST }, ['web'], /公开域名还没有启用/],
    ['首次上线前置写入后报错', {}, { failAfter: FRONT_DIST }, ['web', 'front'], /没有公开地址/],
  ]) {
    const sim = world(options)
    const stopped = await exec('deploy', root, sim, failure)
    assert.equal(stopped.code, 1, name)
    assert.deepEqual(stopped.deploys, deploys, name)
    assert.match(stopped.output, pattern, name)
    // 首次上线没有可退的提交
    const retreat = /此前有正常发布过的提交，可以重新发布它/
    if (name.startsWith('首次上线')) assert.doesNotMatch(stopped.output, retreat, name)
    else assert.match(stopped.output, retreat, name)
    // 命令报错且带域名的是前置时，提示检查路由写入权限
    const routed = deploys.at(-1) === 'front' && (failure.fail || failure.failAfter)
    const permission = /app\.acme\.dev、www\.acme\.dev 所在的 Zone 有没有 Workers Routes 写入权限/
    if (routed) assert.match(stopped.output, permission, name)
    else assert.doesNotMatch(stopped.output, /Workers Routes/, name)
    const again = await exec('deploy', root, sim)
    assert.equal(again.code, 0, `${name}：${again.output}`)
  }
})

test('有计数 Worker 时每种顺序都先部署它；它失败时主 Worker 与前置都不动', async (t) => {
  const root = checkout(t, { limiter: true, placement: OFF })
  for (const [state, order] of [
    [{}, ['limiter', 'web', 'front']],
    [before(), ['limiter', 'front', 'web']],
    [daily(), ['limiter', 'web', 'front']],
  ]) {
    const sim = world(state)
    const failed = await exec('deploy', root, sim, { fail: LIMITER_DIST })
    assert.equal(failed.code, 1)
    assert.deepEqual(failed.deploys, ['limiter'])
    assert.match(failed.output, /计数 Worker这一步没有完成.*主 Worker 与前置都没有改动，网站照常/)
    const { code, deploys, output } = await exec('deploy', root, sim)
    assert.equal(code, 0, output)
    assert.deepEqual(deploys, order)
  }
})

test('退回没有计数 Worker 的旧提交：不部署它，线上那个留着；再发布新提交照常', async (t) => {
  const sim = world(daily())
  assert.equal((await exec('deploy', checkout(t, { limiter: true }), sim)).code, 0)
  const { versionId } = sim.state.workers[LIMITER]
  const back = await exec('deploy', checkout(t), sim)
  assert.equal(back.code, 0, back.output)
  assert.deepEqual(back.deploys, ['web', 'front'])
  assert.equal(sim.state.workers[LIMITER].versionId, versionId)
  assert.equal((await exec('deploy', checkout(t, { limiter: true }), sim)).code, 0)
})

test('主 Worker 的计数绑定不对、产物不是同一环境时，部署前停下', async (t) => {
  const bind = (binding) => ({ durable_objects: { bindings: [binding] } })
  for (const [options, pattern] of [
    [
      { limiter: true, main: bind({ ...COUNTER, script_name: 'acme-web-limiter-staging' }) },
      /env\.production 的 durable_objects\.bindings 应恰好有一条.*acme-web-limiter-production/,
    ],
    [{ main: bind(COUNTER) }, /却没有计数 Worker 的配置/],
    [
      { limiter: true, dist: bind({ ...COUNTER, script_name: 'acme-web-limiter-staging' }) },
      /主 Worker 构建产物的 durable_objects/,
    ],
    [
      { limiter: true, limiterDist: { name: 'acme-web-limiter-staging' } },
      /计数 Worker 构建产物不是 acme-web-limiter-production/,
    ],
  ]) {
    const root = checkout(t, options)
    for (const command of ['check-build', 'deploy']) {
      const { code, deploys, output } = await exec(command, root, world(daily()))
      assert.equal(code, 1)
      assert.deepEqual(deploys, [])
      assert.match(output, pattern)
    }
  }
})

test('jobs 要上传的入口文件不在，或解析后的配置不是同一环境、程序、账号：部署前停下', async (t) => {
  const other = 'e'.repeat(32)
  for (const [options, pattern] of [
    [{ jobsEntry: false }, /找不到 jobs 要上传的 apps\/jobs\/dist\/index\.js，先构建 jobs/],
    [{ jobs: { name: 'acme-jobs-staging' } }, new RegExp(`jobs 要部署到的 Worker 不是 ${JOBS}`)],
    // 环境段没写 name 时，实际部署到「顶层 name-环境」
    [
      { jobs: { name: undefined }, jobsTop: { name: 'other' } },
      new RegExp(`jobs 要部署到的 Worker 不是 ${JOBS}`),
    ],
    [{ jobs: { name: undefined } }, new RegExp(`jobs 要部署到的 Worker 不是 ${JOBS}`)],
    [{ jobsTop: { account_id: other } }, /jobs 部署配置写的 account_id 不是本次发布使用的账号/],
    [{ jobs: { account_id: other } }, /jobs 部署配置写的 account_id 不是本次发布使用的账号/],
    // wrangler 忽略空字符串，改用顶层的账号
    [
      { jobs: { account_id: '' }, jobsTop: { account_id: other } },
      /jobs 部署配置写的 account_id 不是本次发布使用的账号/,
    ],
  ])
    for (const legacy of [false, true])
      for (const command of ['check-build', 'deploy']) {
        const root = checkout(t, { ...options, legacy })
        const { code, deploys, output } = await exec(command, root, world(daily()))
        assert.equal(code, 1)
        assert.deepEqual(deploys, [])
        assert.match(output, pattern)
      }
  const root = checkout(t)
  const config = join(root, 'apps/jobs/wrangler.deploy.json')
  writeFileSync(config, JSON.stringify({ env: { staging: { name: JOBS } } }))
  const wrong = await exec('check-build', root, world(daily()))
  assert.match(wrong.output, /wrangler\.deploy\.json 没有 env\.production/)
  rmSync(config)
  const missing = await exec('check-build', root, world(daily()))
  assert.match(missing.output, /找不到 apps\/jobs\/wrangler\.deploy\.json/)
  // 写了本次发布的账号、两边都用默认名称、默认名称与显式名称相同：都通过
  const own = CREDS.CLOUDFLARE_ACCOUNT_ID
  const top = { name: 'acme-jobs' }
  const implicit = { name: undefined }
  for (const options of [
    { jobsTop: { account_id: own } },
    { jobs: { account_id: '' }, jobsTop: { account_id: own } },
    { jobs: { account_id: own }, jobsTop: { account_id: other } },
    { jobs: { account_id: '' }, jobsTop: { account_id: '' } },
    { jobs: implicit, jobsTop: top },
    { jobs: implicit, jobsTop: top, jobsSource: { ...top, env: { production: {} } } },
    { jobsSource: { ...top, env: { production: {} } } },
  ])
    for (const legacy of [false, true]) {
      const passed = await exec('check-build', checkout(t, { ...options, legacy }), world(daily()))
      assert.equal(passed.code, 0, passed.output)
    }
  const unnamed = checkout(t, { jobsSource: { env: { production: {} } } })
  assert.match(
    (await exec('check-build', unnamed, world(daily()))).output,
    /apps\/jobs\/wrangler\.jsonc 没有 env\.production，或认不出它的程序名称/,
  )
})

test('首次切换要求主域健康：旧主 Worker 正常而经前置不通时停下', async (t) => {
  const sim = world(before())
  sim.state.workers[MAIN].down = true
  const { code, output, deploys } = await exec('deploy', checkout(t, { placement: OFF }), sim)
  assert.equal(code, 1)
  assert.deepEqual(deploys, ['front'])
  assert.match(output, /健康接口返回 503，应为 200/)
})

test('旧提交回退：只部署 web 并取回全部域名，不核对运行位置；之后再次切换仍先前置', async (t) => {
  const sim = world(daily())
  const legacy = checkout(t, { legacy: true })
  const checked = await exec('check', legacy, sim)
  assert.equal(checked.code, 0, checked.output)
  assert.match(checked.output, /旧结构/)
  assert.equal(
    sim.calls.some((path) => path.startsWith('/hyperdrive')),
    false,
  )
  const back = await exec('deploy', legacy, sim)
  assert.equal(back.code, 0, back.output)
  assert.deepEqual(back.deploys, ['web'])
  assert.deepEqual(Object.values(sim.state.domains), [at(MAIN), at(MAIN)])
  const again = await exec('deploy', checkout(t, { placement: OFF }), sim)
  assert.equal(again.code, 0, again.output)
  assert.deepEqual(again.deploys, ['front', 'web'])
})

test('回退目标少一个域名：任何写入前停止并列出', async (t) => {
  for (const options of [
    { legacy: true, main: { routes: custom(HOST) } },
    { front: { routes: custom(HOST) } },
  ])
    for (const command of ['check', 'deploy']) {
      const { code, output, deploys } = await exec(command, checkout(t, options), world(daily()))
      assert.equal(code, 1)
      assert.match(output, /域名 www\.acme\.dev 现在归前置，但目标提交的域名配置里没有它/)
      assert.deepEqual(deploys, [])
    }
})

test('旧提交回退后仍有域名没回到 web 时失败', async (t) => {
  const { code, output } = await exec('deploy', checkout(t, { legacy: true }), world(daily()), {
    onDeploy: (_config, state) => {
      state.domains[WWW].owner = FRONT
    },
  })
  assert.equal(code, 1)
  assert.match(output, /域名 www\.acme\.dev 应归 acme-web-production，现在归另一个 Worker/)
})

test('旧提交回退：前置改过名时从发布工具的检出认出它；没有声明公开域名时停止', async (t) => {
  const front = 'acme-edge'
  const sim = world({
    domains: { [HOST]: at(front), [WWW]: at(front) },
    workers: { [front]: oldFront },
  })
  const root = checkout(t, { legacy: true })
  assert.equal((await exec('check', root, sim)).code, 1)
  const toolsRoot = checkout(t, { front: { name: front } })
  assert.equal((await exec('check', root, sim, {}, { toolsRoot })).code, 0)
  const bare = checkout(t, { legacy: true, main: { routes: [] } })
  const { code, output } = await exec('deploy', bare, world(daily()))
  assert.equal(code, 1)
  assert.match(output, /部署它拿不回域名/)
})

test('域名被占、有普通 DNS 记录、Zone 没启用、路由相交、主 Worker 另有入口时停止并写清原因', async (t) => {
  const root = checkout(t)
  const other = daily()
  other.domains['old.acme.dev'] = at(MAIN)
  const cases = [
    [{ domains: { [HOST]: at('other-site') } }, /域名 app\.acme\.dev 现在归本项目以外的 Worker/],
    [{ dns: [{ type: 'CNAME', name: HOST, content: 'x' }] }, /已有普通 DNS 记录（CNAME）/],
    [{ zone: { status: 'pending' } }, /Zone 列表失败：返回内容不完整或格式不对/],
    [{ zone: { account: { id: 'e'.repeat(32) } } }, /Zone 列表失败/],
    [
      { ...daily(), routes: [{ pattern: '*.acme.dev/*', script: 'logger' }] },
      /路由 \*\.acme\.dev\/\* 与 app\.acme\.dev、www\.acme\.dev 相交.*可能属于别的项目/,
    ],
    [
      { ...daily(), routes: [{ pattern: 'direct.acme.dev/*', script: MAIN }] },
      /路由 direct\.acme\.dev\/\* 直接指向主 Worker/,
    ],
    [other, /主 Worker 另有域名 old\.acme\.dev/],
  ]
  for (const [options, pattern] of cases)
    for (const command of ['check', 'deploy']) {
      const { code, output, deploys } = await exec(command, root, world(options))
      assert.equal(code, 1)
      assert.match(output, pattern)
      assert.doesNotMatch(output, /删掉这条路由|other-site|logger/)
      assert.deepEqual(deploys, [])
    }
})

test('第三方登录的密钥名称：缺一个就在改动任何东西之前停下，只列名称', async (t) => {
  const GOOGLE = ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET']
  const check = (checkoutOptions, worldOptions) =>
    exec('check', checkout(t, checkoutOptions), world(worldOptions))
  const many = Array.from({ length: 30 }, (_, index) => `OTHER_${index}`)
  for (const [oauth, main, secrets] of [
    [['google'], {}, [...many, ...GOOGLE]],
    // client id 不是秘密，写在 wrangler 配置里也算有
    [['google'], { vars: { GOOGLE_CLIENT_ID: 'public-id' } }, ['GOOGLE_CLIENT_SECRET']],
    [[], {}, []],
  ]) {
    const { code, output } = await check({ oauth, main }, { ...daily(), secrets })
    assert.equal(code, 0, output)
    assert.doesNotMatch(output, /public-id|OTHER_/)
  }
  const lacking = await check({ oauth: ['google', 'github'] }, { ...daily(), secrets: GOOGLE })
  assert.equal(lacking.code, 1)
  assert.match(lacking.output, /缺少第三方登录的密钥 GITHUB_CLIENT_ID、GITHUB_CLIENT_SECRET/)
  assert.match(lacking.output, /数据库与线上 Worker 都没有改动/)
  // 首次上线：主 Worker 还没建，同样停下并说明先录入
  const first = await check({ oauth: ['google'] }, {})
  assert.equal(first.code, 1)
  assert.match(first.output, /acme-web-production 还不存在.*GOOGLE_CLIENT_ID、GOOGLE_CLIENT_SECRET/)
  // 先录入密钥时 wrangler 会建一个空的 Worker，之后仍按首次上线走
  const seeded = await check(
    { oauth: ['google'] },
    { workers: { [MAIN]: newMain }, secrets: GOOGLE },
  )
  assert.equal(seeded.code, 0, seeded.output)
  assert.match(seeded.output, /首次上线/)
  const denied = await check({ oauth: ['google'] }, { ...daily(), deny: /secrets$/ })
  assert.equal(denied.code, 1)
  assert.match(denied.output, /Worker 密钥名称.*Workers Scripts Read/)
  const unknown = await check({ oauth: ['acme-id'] }, daily())
  assert.equal(unknown.code, 1)
  assert.match(unknown.output, /不知道第三方登录 acme-id 需要哪些密钥/)
  // 回滚到没有前置的旧提交时登录页是动态的，不核对
  const legacy = await check({ oauth: ['google'], legacy: true }, daily())
  assert.equal(legacy.code, 0, legacy.output)
})

test('前置登记的密钥没有录入（含前置还不存在）：在改动任何东西之前停下，只列名称', async (t) => {
  const front = { secrets: { required: ['CRAWLER_TOKEN', 'OTHER_TOKEN'] } }
  const check = (state, options) => exec('check', checkout(t, { front, ...options }), world(state))
  const lacking = await check({ ...daily(), secrets: ['OTHER_TOKEN'] })
  assert.equal(lacking.code, 1)
  assert.match(
    lacking.output,
    /前置 acme-web-front-production 上缺少密钥 CRAWLER_TOKEN。.*--config wrangler\.front\.jsonc --env production/,
  )
  assert.match(lacking.output, /数据库与线上 Worker 都没有改动/)
  const absent = await check(before(), { placement: OFF })
  assert.equal(absent.code, 1)
  assert.match(
    absent.output,
    /acme-web-front-production 还不存在，没有密钥 CRAWLER_TOKEN、OTHER_TOKEN/,
  )
  const denied = await check({ ...daily(), deny: /secrets$/ })
  assert.equal(denied.code, 1)
  assert.match(denied.output, /Workers Scripts Read/)
  const complete = await check({ ...daily(), secrets: ['CRAWLER_TOKEN', 'OTHER_TOKEN'] })
  assert.equal(complete.code, 0, complete.output)
  // 没有登记时不多读一次接口；退回没有前置的旧提交时不核对
  const sim = world({ ...daily(), deny: /secrets$/ })
  assert.equal((await exec('check', checkout(t), sim)).code, 0)
  assert.equal((await check({ ...daily(), deny: /secrets$/ }, { legacy: true })).code, 0)
})

test('核对的密钥名称就是登录页与认证用的那几个', () => {
  assert.deepEqual(OAUTH_SECRETS, OAUTH_CREDENTIALS)
})

test('读后易主：每次部署命令之前重新核对，变了就停，不接管', async (t) => {
  const steal = (state) => {
    state.domains[WWW] = at('other-site')
  }
  // 日常：主 Worker 部署后、前置部署前被别人绑走
  const late = world(daily())
  const second = await exec('deploy', checkout(t), late, {
    onDeploy: (config, state) => config === MAIN_DIST && steal(state),
  })
  assert.equal(second.code, 1)
  assert.deepEqual(second.deploys, ['web'])
  assert.equal(late.state.domains[WWW].owner, 'other-site')
  // 第一次部署前：判定顺序之后、写入之前变化
  for (const [options, legacy] of [
    [before(), false],
    [daily(), true],
  ]) {
    let reads = 0
    const early = world({
      ...options,
      onRead: (path, state) => {
        if (path.endsWith('/workers/routes') && ++reads === 1) queueMicrotask(() => steal(state))
      },
    })
    const result = await exec('deploy', checkout(t, { legacy, placement: OFF }), early)
    assert.equal(result.code, 1)
    assert.deepEqual(result.deploys, [])
    assert.match(result.output, /归本项目以外的 Worker/)
  }
  // 仍归本项目、但换了一个 Worker：也停
  const moved = await exec('deploy', checkout(t), world(daily()), {
    onDeploy: (config, state) => {
      if (config === MAIN_DIST) state.domains[WWW] = at(null, FRONT)
    },
  })
  assert.equal(moved.code, 1)
  assert.match(moved.output, /域名 www\.acme\.dev 的归属在发布途中变了/)
  assert.deepEqual(moved.deploys, ['web'])
})

test('只读响应不完整一律算读取失败，不当成「没有」', async (t) => {
  const root = checkout(t)
  const bad = [
    () => new Response(''),
    () => json({ success: true }),
    () => json({ success: true, result: {} }),
    () => json({ success: true, result: [{ hostname: HOST }] }),
    () =>
      json({ success: true, result: [], result_info: { page: 1, total_count: 3, total_pages: 1 } }),
    () => json({ success: true, result: [], result_info: { page: 1, total_pages: 2 } }),
    () => json({ success: true, result: [], result_info: 'x' }),
  ]
  for (const make of bad)
    for (const pattern of [
      /^\/workers\/domains$/,
      /workers\/routes$/,
      /^\/workers\/workers\/[^/]+$/,
      /^\/hyperdrive/,
    ]) {
      // 路由接口不分页，只有分页信息不对时也应失败
      const sim = world({ ...daily(), reply: (path) => (pattern.test(path) ? make() : undefined) })
      const { code, output } = await exec('check', root, sim)
      assert.equal(code, 1, `${pattern} ${output}`)
      assert.match(output, /失败：(返回内容不完整|分页)/)
    }
  // 首次上线才读的两项
  for (const pattern of [/^\/zones$/, /dns_records$/])
    for (const make of bad.slice(0, 3)) {
      const sim = world({ reply: (path) => (pattern.test(path) ? make() : undefined) })
      assert.equal((await exec('check', root, sim)).code, 1)
    }
})

test('分页中断：DNS 列表第 2 页缺失、信息前后不一致或条数不够时，核对不通过', async (t) => {
  const first = { page: 1, per_page: 1, total_count: 2, total_pages: 2 }
  const item = { name: HOST, type: 'TXT' }
  const page = (result, info) => json({ success: true, result, result_info: info })
  const root = checkout(t)
  for (const [name, second] of [
    ['空数组且没有分页信息', () => page([])],
    ['有内容但没有分页信息', () => page([item])],
    ['页码不对', () => page([item], first)],
    ['总数变了', () => page([item], { ...first, page: 2, total_count: 3 })],
    ['总页数变了', () => page([item], { ...first, page: 2, total_pages: 3 })],
    ['类型不对', () => page([item], { ...first, page: 2, total_count: '2' })],
    ['条数不够', () => page([], { ...first, page: 2 })],
    ['没有总页数', () => page([item], { page: 2, per_page: 1, total_count: 2 })],
  ]) {
    const sim = world({
      reply: (path, url) => {
        if (!path.endsWith('/dns_records')) return
        return url.searchParams.has('page') ? second() : page([item], first)
      },
    })
    const { code, output } = await exec('check', root, sim)
    assert.equal(code, 1, name)
    assert.match(output, /列表失败：分页/, name)
  }
})

test('自定义域名列表的条数、总数、重复项有一处对不上就算读取失败，零写入', async (t) => {
  const item = (hostname, service = FRONT) => ({ hostname, service, zone_id: ZONE, enabled: true })
  const info = (count, total = count) => ({ page: 1, per_page: 100, count, total_count: total })
  const outcome = async (parameter, value, result, result_info) => {
    const sim = world({
      ...daily(),
      reply: (path, url) => {
        if (path !== '/workers/domains' || url.searchParams.get(parameter) !== value) return
        assert.equal(url.searchParams.get('per_page'), '100')
        assert.ok(!url.searchParams.has('page'), '只读一页')
        return json({ success: true, result, result_info })
      },
    })
    const root = checkout(t, { legacy: true, main: { routes: custom(HOST) } })
    return exec('deploy', root, sim)
  }
  for (const [name, ...input] of [
    ['按主机名：说有一条却是空的', 'hostname', HOST, [], info(1, 0)],
    ['按主机名：总数不为 0 却是空的', 'hostname', HOST, [], info(0, 1)],
    ['按主机名：没有分页信息', 'hostname', HOST, []],
    ['按主机名：空的却说有两页', 'hostname', HOST, [], { ...info(0), total_pages: 2 }],
    ['按 Worker：有内容却说零页', 'service', FRONT, [item(HOST)], { ...info(1), total_pages: 0 }],
    ['按 Worker：每页 0 条却有内容', 'service', FRONT, [item(HOST)], { ...info(1), per_page: 0 }],
    [
      '按 Worker：没有每页条数',
      'service',
      FRONT,
      [item(HOST)],
      { ...info(1), per_page: undefined },
    ],
    ['按 Worker：没读全', 'service', FRONT, [item(HOST)], info(1, 2)],
    ['按 Worker：重复', 'service', FRONT, [item(HOST), item(HOST)], info(2)],
    ['按 Worker：不是第一页', 'service', FRONT, [item(HOST)], { ...info(1), page: 2 }],
  ]) {
    const { code, output, deploys } = await outcome(...input)
    assert.equal(code, 1, name)
    assert.match(output, /Worker 自定义域名 列表失败：(分页|返回内容不完整)/, name)
    assert.deepEqual(deploys, [], name)
  }
  // 读全时两个域名都认得：旧结构只声明了 HOST，仍归前置的 WWW 要拦下
  const both = await outcome('service', FRONT, [item(HOST), item(WWW)], info(2))
  assert.equal(both.code, 1)
  assert.match(both.output, /www\.acme\.dev/)
  assert.doesNotMatch(both.output, /列表失败/)
  assert.deepEqual(both.deploys, [])
})

test('外部 Worker 的名字碰巧是对象的继承属性时也不接管', async (t) => {
  for (const name of ['constructor', 'toString', '__proto__']) {
    const sim = world(daily())
    sim.state.domains[WWW] = at(name)
    const { code, output, deploys } = await exec('deploy', checkout(t), sim)
    assert.equal(code, 1)
    assert.match(output, /域名 www\.acme\.dev 现在归本项目以外的 Worker/)
    assert.deepEqual(deploys, [])
  }
})

test('逐域证明要连续满 3 次：次数用完时末轮正常、中间断过都不算', async (t) => {
  // 每轮 www 是否带标识；served 的次数等于数组长度
  for (const [rounds, code] of [
    [[0, 0, 0, 1], 1],
    [[0, 0, 1, 1], 1],
    [[1, 1, 0, 1, 1], 1],
    [[0, 1, 1, 1], 0],
  ]) {
    let round = 0
    const sim = world({
      ...before(),
      respond: (hostname, response) => {
        if (hostname !== WWW || !response.headers.has('x-front-commit')) return response
        if (rounds[round++] !== 0) return response
        return new Response(null, { status: 301, headers: { location: `${URL_}/api/health` } })
      },
    })
    const result = await exec(
      'deploy',
      checkout(t, { placement: OFF }),
      sim,
      {},
      {
        wait: {
          health: { intervalMs: 5, timeoutMs: 40, requestTimeoutMs: 1_000 },
          activation: { attempts: 2, intervalMs: 1 },
          served: { attempts: rounds.length, intervalMs: 1 },
        },
      },
    )
    assert.equal(result.code, code, `${rounds}：${result.output}`)
    assert.deepEqual(result.deploys, code ? ['front'] : ['front', 'web'])
    if (code) assert.match(result.output, /只连续 [12] 次由本次前置回应，需要连续 3 次/)
  }
})

test('Worker 详情省略两个地址开关时按关闭处理', async (t) => {
  const subdomain = { enabled: undefined, previews_enabled: undefined }
  assert.equal((await exec('check', checkout(t), world({ ...daily(), subdomain }))).code, 0)
  assert.equal((await verifyLive(t, undefined, { subdomain })).code, 0)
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
    const { code, output } = await exec('check', root, world({ ...options, deny }))
    assert.equal(code, 1)
    assert.match(output, permission)
    assert.match(output, /都没有改动/)
  }
})

test('配置或构建产物不对时在部署前停下', async (t) => {
  const missing = checkout(t)
  rmSync(join(missing, 'apps/web/dist'), { recursive: true })
  for (const command of ['check-build', 'deploy'])
    assert.match((await exec(command, missing, world(daily()))).output, /先构建 web/)
  for (const [options, pattern] of [
    [{ main: { routes: ROUTES } }, /不能有 route/],
    [{ main: { workers_dev: undefined } }, /要写明 "workers_dev": false/],
    [{ dist: { routes: ROUTES } }, /构建产物不能有 routes/],
    [{ dist: { route: `${HOST}/*` } }, /构建产物不能写 route/],
    [{ dist: { route: '' } }, /构建产物不能写 route/],
    [{ main: { route: '' } }, /不能写 route/],
    [{ top: { route: `${HOST}/*` } }, /顶层 不能写 route/],
    [{ top: { routes: [] } }, /顶层 不能写 routes/],
    [{ front: { routes: [...ROUTES, ...custom('x.invalid')] } }, /x\.invalid 是占位值/],
    [{ dist: { workers_dev: true } }, /构建产物要写明 "workers_dev": false/],
    [{ dist: { preview_urls: undefined } }, /构建产物要写明 "preview_urls": false/],
    [{ dist: { vars: { LOCAL_DEMO: '1' } } }, /本地演示（server\/wrangler\.json）/],
    [{ files: { 'server/index.js': DEMO_MARKER } }, /本地演示（server\/index\.js）/],
    [{ files: { 'front/index.js': DEMO_MARKER } }, /本地演示（front\/index\.js）/],
    [{ files: { 'client/login.html': DEMO_MARKER } }, /本地演示（client\/login\.html）/],
    [{ dist: { account_id: 'e'.repeat(32) } }, /主 Worker 构建产物写的 account_id 不是本次/],
    [{ frontDist: { account_id: 'e'.repeat(32) } }, /前置构建产物写的 account_id 不是本次/],
    [
      {
        frontDist: { routes: [...ROUTES, { pattern: 'other.acme.dev/*', zone_name: 'acme.dev' }] },
      },
      /前置构建产物的.*路由与配置不同/,
    ],
    [{ frontDist: { routes: [...ROUTES, 'other.acme.dev/*'] } }, /路由与配置不同/],
    [{ frontDist: { route: 'other.acme.dev/*' } }, /路由与配置不同/],
    [{ frontDist: { routes: [ROUTES[0], { ...ROUTES[1], enabled: false }] } }, /路由与配置不同/],
    [{ front: { routes: [...ROUTES, 'other.acme.dev/*'] } }, /每条只能写 pattern/],
    [{ front: { routes: [ROUTES[0], { ...ROUTES[1], enabled: false }] } }, /每条只能写 pattern/],
    [{ front: { routes: [ROUTES[0], { ...ROUTES[1], zone_id: ZONE }] } }, /每条只能写 pattern/],
    [
      { legacy: true, dist: { routes: [...ROUTES, 'other.acme.dev/*'] } },
      /web 构建产物里的路由与配置不同/,
    ],
    [
      // 一条含逗号的路由不能与配置里的两条相等
      {
        legacy: true,
        main: { routes: [...ROUTES, 'a.acme.dev/*', 'b.acme.dev/*'] },
        dist: { routes: [...ROUTES, 'a.acme.dev/*,b.acme.dev/*'] },
      },
      /web 构建产物里的路由与配置不同/,
    ],
    [{ legacy: true, dist: { account_id: 'e'.repeat(32) } }, /web 构建产物写的 account_id/],
    [{ dist: { name: 'acme-web-staging' } }, /核对 CLOUDFLARE_ENV/],
    [{ dist: { placement: OFF } }, /运行位置与配置不同/],
    [{ front: { routes: custom(WWW) } }, /没有公开域名/],
    [
      { front: { services: [{ binding: 'MAIN', service: 'web-staging' }] } },
      /指向同一环境的主 Worker/,
    ],
    [
      { front: { services: [{ binding: 'MAIN', service: MAIN, entrypoint: 'Login' }] } },
      /MAIN 绑定多写了 entrypoint/,
    ],
    [
      { frontDist: { services: [{ binding: 'MAIN', service: MAIN, environment: 'staging' }] } },
      /前置构建产物的 MAIN 绑定多写了 environment/,
    ],
  ]) {
    const root = checkout(t, options)
    for (const command of ['check-build', 'deploy']) {
      const { code, output, deploys } = await exec(command, root, world(daily()))
      assert.equal(code, 1)
      assert.match(output, pattern)
      assert.doesNotMatch(output, /e{32}/)
      assert.deepEqual(deploys, [])
    }
  }
})

test('构建后的产物核对不联网、不需要令牌；没有账号编号时停下', async (t) => {
  const offline = { fetch: () => assert.fail('不应联网') }
  const env = { CLOUDFLARE_ACCOUNT_ID: CREDS.CLOUDFLARE_ACCOUNT_ID }
  for (const options of [{}, { limiter: true }, { legacy: true }]) {
    const root = checkout(t, options)
    const good = await exec('check-build', root, world(), {}, { ...offline, env })
    assert.equal(good.code, 0, good.output)
    const bare = await exec('check-build', root, world(), {}, { ...offline, env: {} })
    assert.equal(bare.code, 1)
    assert.match(bare.output, /没有设置 CLOUDFLARE_ACCOUNT_ID/)
  }
})

test('运行位置：与数据库不符、对照表缺地区、占位、漏写、认不出主机时停止', async (t) => {
  // 用不存在的地区：真实地区以后可能补进对照表
  const unlisted = 'ep-secret-x.c-2.nowhere-9.aws.neon.tech'
  const table = { ...placementTable(), environments: { production: 'aws-us-east-2' } }
  const vpc = () => json({ success: true, result: { origin: { service_id: 'vpc' } } })
  const viaVpc = { reply: (path) => (path.startsWith('/hyperdrive') ? vpc() : undefined) }
  for (const [placement, options, extra, code, pattern] of [
    [{ region: 'aws:us-east-2' }, {}, {}, 1, /应放在 aws:us-east-1.*写的是 没有登记的地区/],
    [EAST, { host: unlisted }, {}, 1, /没有实测结果/],
    [{ region: PLACEHOLDER_REGION }, {}, {}, 1, /还是占位值.*aws:us-east-1/],
    // 表里还没有该地区：说明先实测再填到哪个字段
    [
      { region: PLACEHOLDER_REGION },
      { host: unlisted },
      {},
      1,
      /没有实测结果.*填到 .*env\.production\.placement/,
    ],
    [null, {}, {}, 1, /没有写 placement/],
    [{ mode: 'smart' }, {}, {}, 1, /只能写/],
    [{ region: 'off' }, {}, {}, 1, /只能写/],
    [EAST, { host: 'secret-token.db.internal' }, {}, 1, /认不出.*environments 写上 "production"/],
    [EAST, { host: 'secret-token.db.internal' }, { table }, 0, /与实测对照表一致/],
    [EAST, viaVpc, { table }, 0, /与实测对照表一致/],
    [{ mode: 'off' }, { deny: /^\/hyperdrive/ }, {}, 0, /跳过地区比较/],
  ]) {
    const result = await exec(
      'check',
      checkout(t, { placement }),
      world({ ...daily(), ...options }),
      {},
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
  assert.equal(configuredRegion({ mode: 'off' }), 'off')
  assert.equal(configuredRegion(EAST), EAST.region)
  for (const placement of [
    null,
    {},
    { region: 'off' },
    { region: [EAST.region] },
    { mode: 'targeted', region: 'aws:x' },
    { target: [EAST] },
  ])
    assert.equal(configuredRegion(placement), null, JSON.stringify(placement))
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
  for (const command of ['check', 'check-build'])
    assert.equal(parseCliArgs([command, ...base]).command, command)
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

/** 一段假的 wrangler 输出：颜色转义、跨行、URL 编码、数据库主机名都带着敏感内容 */
const leaky = [
  `\u001b[31msecret\u001b[0m-token ${CREDS.CLOUDFLARE_ACCOUNT_ID.slice(0, 16)}`,
  `${CREDS.CLOUDFLARE_ACCOUNT_ID.slice(16)} secret%2Dtoken ${DB_HOST}`,
  'A request to the Cloudflare API failed. bad secret-token \u001b[2m[code: 10023]\u001b[0m',
]

test('wrangler 的输出一个字都不转发，只认出 Cloudflare 数字错误码', async (t) => {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  })
  let args
  const done = runWrangler({
    root: '/repo',
    config: FRONT_DIST,
    sha: NEW,
    output: '/tmp/out',
    env: CREDS,
    spawn: (_command, list) => {
      args = list
      return child
    },
  })
  child.stdout.end(leaky.slice(0, 2).join('\n'))
  child.stderr.end(leaky[2])
  await new Promise((resolve) => setImmediate(resolve))
  child.emit('close', 3)
  assert.deepEqual(await done, { code: 3, codes: ['10023'], timedOut: false })
  assert.ok(args.includes('--no-bundle') && args.includes('--no-x-provision'))

  // 部署脚本自己的日志：健康接口的异常字段、异常正文、非数字错误码也不回显
  const secret = leaky.join('\n')
  const outputs = [
    await exec('deploy', checkout(t), world({ ...daily(), health: { version: secret } })),
    await exec(
      'deploy',
      checkout(t),
      world(daily()),
      {},
      {
        wrangler: async () => {
          throw new Error(secret)
        },
      },
    ),
    await exec(
      'check',
      checkout(t),
      world({
        ...daily(),
        reply: () => json({ success: false, errors: [{ code: secret, message: secret }] }, 500),
      }),
    ),
    await exec(
      'check',
      checkout(t),
      world(daily()),
      {},
      {
        fetch: async () => {
          throw Object.assign(new Error(secret), { name: secret })
        },
      },
    ),
  ]
  const broken = checkout(t)
  writeFileSync(join(broken, 'apps/web/wrangler.deploy.json'), `{"token": "${secret}`)
  outputs.push(await exec('check', broken, world(daily())))
  for (const { code, output } of outputs) {
    assert.equal(code, 1)
    assert.doesNotMatch(output, /%2D|d{16}|request to the/)
    assert.equal(output.includes('\u001b'), false)
  }
})

test('wrangler 超时：连同它启动的子进程一起结束，只动自己启动的进程组', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'deploy-web-kill-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const late = join(root, 'late-write')
  const { spawn } = await import('node:child_process')
  // 与 pnpm → wrangler 相同的两层进程：里层 1.5 秒后写文件，代表超时后仍在写入
  const inner = `setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(late)}, 'x'), 1500)`
  const outer = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(inner)}], { stdio: 'inherit' }); setInterval(() => {}, 1000)`
  const result = await runWrangler({
    root,
    config: FRONT_DIST,
    sha: NEW,
    output: join(root, 'out'),
    env: process.env,
    timeoutMs: 400,
    spawn: (_command, _args, options) => spawn(process.execPath, ['-e', outer], options),
  })
  assert.equal(result.timedOut, true)
  await sleep(1_800)
  assert.equal(existsSync(late), false)
})

/** 发布完成后的核对：全部 Worker、域名、公开地址与运行位置。 */
async function verifyLive(t, change = () => {}, options = {}) {
  const root = checkout(t, { limiter: true })
  const sim = world(daily())
  const deployed = await exec('deploy', root, sim)
  assert.equal(deployed.code, 0, deployed.output)
  sim.state.workers[JOBS] = { versionId: version(800) }
  writeFileSync(
    join(root, 'jobs.ndjson'),
    `${JSON.stringify({ type: 'deploy', worker_name: JOBS, version_id: version(800) })}\n`,
  )
  change(sim.state)
  const live = world({ ...sim.state, ...options })
  const lines = []
  const code = await verifyActivation({
    api: createCloudflareApi({
      token: CREDS.CLOUDFLARE_API_TOKEN,
      accountId: CREDS.CLOUDFLARE_ACCOUNT_ID,
      fetch: live.fetch,
    }),
    healthUrl: `${URL_}/api/health`,
    attempts: 2,
    intervalMs: 1,
    fetch: live.fetch,
    write: (line) => lines.push(line),
    ...(await verificationScope({
      root,
      sha: NEW,
      jobs: join(root, 'jobs.ndjson'),
      web: join(root, 'wrangler-web.ndjson'),
      front: join(root, 'wrangler-front.ndjson'),
      limiter: join(root, 'wrangler-limiter.ndjson'),
    })),
  })
  return { code, output: lines.join('\n') }
}

test('发布后核对：全部一致时通过；任一项不符时失败并指出是哪一项', async (t) => {
  const good = await verifyLive(t)
  assert.equal(good.code, 0, good.output)
  assert.match(good.output, new RegExp(`域名 ${HOST}、${WWW} 归 ${FRONT}`))
  const route = (pattern, script) => (state) => state.routes.push({ pattern, script })
  for (const [change, options, pattern] of [
    [
      (state) => (state.domains[WWW] = at(MAIN)),
      {},
      /www\.acme\.dev 应归 acme-web-front-production，现在归另一个 Worker/,
    ],
    [(state) => (state.domains[WWW].enabled = false), {}, /已停用/],
    [(state) => (state.domains['old.acme.dev'] = at(MAIN)), {}, /还有自己的域名 old\.acme\.dev/],
    [route('direct.acme.dev/*', MAIN), {}, /路由 direct\.acme\.dev\/\* 直接指向主 Worker/],
    [route('*.acme.dev/x', 'logger'), {}, /路由 \*\.acme\.dev\/x 与 .* 相交/],
    [undefined, { subdomain: { enabled: true } }, /workers\.dev 地址没有关闭/],
    [undefined, { subdomain: { previews_enabled: true } }, /版本预览地址没有关闭/],
    [undefined, { subdomain: { enabled: 'no' } }, /Worker 详情 读取失败/],
    [(state) => (state.workers[MAIN].down = true), {}, /健康接口返回 HTTP 503，应为 200/],
    [undefined, { health: { db: { status: 'down' } } }, /显示数据库不可用/],
    [undefined, { health: { version: OLD } }, /web 提交 b{40} 不是本次提交/],
    [(state) => (state.workers[FRONT].sha = OLD), {}, /前置 提交 b{40} 不是本次提交/],
    [
      (state) => (state.workers[LIMITER].versionId = version(998)),
      {},
      /limiter（acme-web-limiter-production）当前版本 \S+998 不是这次上传的/,
    ],
    [(state) => (state.workers[MAIN].placement = undefined), {}, /线上 off，配置 aws:us-east-1/],
    [
      (state) => (state.workers[FRONT].versionId = version(999)),
      {},
      /前置 Worker 版本 \S+999 与控制面/,
    ],
  ]) {
    const { code, output } = await verifyLive(t, change, options)
    assert.equal(code, 1)
    assert.match(output, pattern)
  }
})

test('核对时间用完就停：同一项里还没发的请求也不再发', async () => {
  let clock = 0
  const calls = []
  const spend = (result) => async (name) => {
    calls.push(name)
    clock += 60
    return result
  }
  const code = await verifyActivation({
    api: {
      currentDeployment: async () => ({
        versions: [{ versionId: version(1), percentage: 100 }],
      }),
      workerDomain: spend({ service: FRONT, zoneId: ZONE, enabled: true }),
      zoneRoutes: spend([]),
    },
    uploads: { front: { workerName: FRONT, versionId: version(1) } },
    domains: [HOST, WWW],
    timeoutMs: 100,
    now: () => clock,
    write: () => {},
  })
  assert.equal(code, 1)
  assert.deepEqual(calls, [HOST, WWW])
})

test('核对范围取自目标提交：有前置、计数 Worker 时漏写参数报错，旧提交忽略这些参数并核对域名回到 web', async (t) => {
  const upload = (root, name, worker, number) => {
    const path = join(root, `${name}.ndjson`)
    writeFileSync(
      path,
      JSON.stringify({ type: 'deploy', worker_name: worker, version_id: version(number) }),
    )
    return path
  }
  const files = (root) => ({
    root,
    jobs: upload(root, 'jobs', JOBS, 1),
    web: upload(root, 'web', MAIN, 2),
    'web-config': join(root, 'apps/web/dist/server/wrangler.json'),
  })
  await assert.rejects(verificationScope(files(checkout(t))), /必须给 --front/)
  await assert.rejects(
    verificationScope(files(checkout(t, { limiter: true }))),
    /有计数 Worker，必须给 --limiter/,
  )
  const root = checkout(t)
  await assert.rejects(
    verificationScope({ ...files(root), front: upload(root, 'front', FRONT, 3) }),
    /必须给 --sha/,
  )
  const scope = await verificationScope({
    ...files(checkout(t, { legacy: true })),
    front: '/不存在',
    limiter: '/不存在',
  })
  assert.deepEqual(Object.keys(scope.uploads), ['jobs', 'web'])
  assert.deepEqual(scope.domains, [HOST, WWW])
  assert.equal(scope.placement, undefined)
})

test('运行报告：只算本次版本的成功样本；响应头缺失、机房或耗时偏离只警告', async () => {
  const sample = (latencyMs, header = 'remote-IAD', status = 200, id = version(1)) =>
    json(
      { workerVersionId: id, db: { status: 'up', latencyMs } },
      status,
      header ? { 'cf-placement': header } : {},
    )
  const report = (samples, region = EAST.region) => {
    let index = 0
    return reportRuntime({
      healthUrl: `${URL_}/api/health`,
      versionId: version(1),
      region,
      samples: samples.length,
      fetch: async () => samples[index++],
    })
  }
  const repeat = (...args) => Array.from({ length: 5 }, () => sample(...args))
  assert.deepEqual(await report(repeat(15)), [
    '主 Worker 运行位置：aws:us-east-1；实际机房：IAD；查库中位数：15 ms（5 次）',
  ])
  assert.deepEqual(
    await report([
      sample(10),
      sample(20),
      sample(900, 'remote-ORD', 503),
      json({ workerVersionId: version(1), db: { status: 'down', latencyMs: 900 } }, 200, {
        'cf-placement': 'remote-ORD',
      }),
      sample(900, 'remote-ORD', 200, version(2)),
    ]),
    ['主 Worker 运行位置：aws:us-east-1；实际机房：IAD；查库中位数：15 ms（2 次）'],
  )
  assert.match((await report(repeat(15, null))).join('\n'), /::warning::公开响应没有 cf-placement/)
  assert.match((await report(repeat(15, 'local-ORD'))).join('\n'), /::warning::主 Worker 在 ORD/)
  assert.match((await report(repeat(95))).join('\n'), /::warning::查库中位数 95 ms/)
  assert.equal((await report(repeat(95, null), 'off')).length, 1)
})

// 测量脚本的安全与判定用例：只用回环地址与替身统计，不访问线上。
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const COOKIE = 'fake-cookie-value'
const PASSWORD = 'fake-password-value'
const TOKEN = 'fake-token-value'
const RAY = '0123456789abcdef-NRT'
const ttfb = fileURLToPath(new URL('ttfb.mjs', import.meta.url))
const connect = fileURLToPath(new URL('connect.mjs', import.meta.url))

let dir
let server
let other
let origin
let otherHits = 0

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'front-worker-probe-'))
  other = createServer((_req, res) => {
    otherHits++
    res.end('ok')
  })
  server = createServer((req, res) => {
    if (req.url === '/redirect')
      res.writeHead(307, { location: `http://127.0.0.1:${other.address().port}/` })
    else if (req.url === '/echo')
      res.writeHead(200, { 'cf-ray': `x-${PASSWORD}`, 'cf-placement': `${COOKIE} ${PASSWORD}` })
    else res.writeHead(200, { 'cf-ray': RAY, 'cf-placement': 'remote-SJC' })
    res.end('ok')
  })
  for (const item of [server, other]) {
    item.listen(0, '127.0.0.1')
    await once(item, 'listening')
  }
  origin = `127.0.0.1:${server.address().port}`
})

after(() => {
  server.close()
  other.close()
  rmSync(dir, { recursive: true, force: true })
})

async function run(args, env = {}) {
  const child = spawn(process.execPath, args, {
    env: { PATH: process.env.PATH, HOME: dir, CURL_HOME: dir, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  child.stdout.on('data', (chunk) => (output += chunk))
  child.stderr.on('data', (chunk) => (output += chunk))
  const [code] = await once(child, 'close')
  return { code, output }
}

const read = (file) => readFileSync(file, 'utf8')
const rowsOf = (file) =>
  read(file)
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))

async function sample(url, extra = []) {
  const out = join(dir, 'sample.jsonl')
  const args = ['--phase', 'test', '--n', '1', '--interval', '0', '--target', `login=${url}`]
  const result = await run(
    [
      ttfb,
      'sample',
      ...args,
      '--cookie-env',
      'COOKIE',
      '--body-env',
      'login=BODY',
      '--out',
      out,
      ...extra,
    ],
    { COOKIE: `session=${COOKIE}`, BODY: JSON.stringify({ password: PASSWORD }) },
  )
  return { ...result, out }
}

async function probe(url, env, extra = []) {
  const out = join(dir, 'connect.jsonl')
  const result = await run(
    [connect, '--network', 'test', '--n', '1', '--target', `site=${url}`, '--out', out, ...extra],
    env,
  )
  return { ...result, out }
}

/** 用替身统计跑 report；`stats` 为 { Worker: 行[] }，或 { error: 说明 } */
async function report(samples, stats, extra = ['--script', 'page=front,main', '--placed', 'main']) {
  const mock = join(dir, 'mock-fetch.mjs')
  writeFileSync(
    mock,
    `const stats = ${JSON.stringify(stats)}
globalThis.fetch = async (_url, { body, headers }) => {
  const token = headers.authorization
  if (stats.error === 'network') throw new Error('failed with ' + token)
  if (stats.error === 'graphql') return Response.json({ errors: [{ message: 'echo ' + token }] })
  if (stats.error === 'text') return new Response('echo ' + token)
  const rows = stats[JSON.parse(body).variables.script]
  return Response.json({ data: { viewer: { accounts: [{ workersInvocationsAdaptive: rows }] } } })
}`,
  )
  const seed = join(dir, 'seed.jsonl')
  const out = join(dir, 'report.jsonl')
  writeFileSync(seed, samples.map((item) => JSON.stringify(item)).join('\n'))
  writeFileSync(out, '')
  const result = await run(['--import', mock, ttfb, 'report', seed, ...extra, '--out', out], {
    CLOUDFLARE_API_TOKEN: TOKEN,
    CLOUDFLARE_ACCOUNT_ID: 'fake-account',
  })
  return { ...result, rows: rowsOf(out) }
}

const at = (time) => `2026-01-01T${time}.000Z`
const hit = (from, to = from, extra = {}) => ({
  at: at(from),
  endedAt: at(to),
  phase: 'test',
  target: 'page',
  exitCode: 0,
  status: 200,
  colo: 'NRT',
  waitMs: 100,
  ...extra,
})
const stat = (minute, colo, requests, startupCpuTimeUs, scriptVersion = 'v1') => ({
  dimensions: { datetimeMinute: `2026-01-01T${minute}:00Z`, coloCode: colo, scriptVersion },
  sum: { requests, startupCpuTimeUs },
})
const states = ({ code, output, rows }) => {
  assert.equal(code, 0, output)
  return rows.map(({ state }) => state)
}

test('响应头带回的凭据不进结果，格式合格的数据中心照常保存', async () => {
  const echoed = await sample(`http://${origin}/echo`)
  assert.equal(echoed.code, 0, echoed.output)
  assert.doesNotMatch(echoed.output + read(echoed.out), /fake-(cookie|password)/)
  const [bad] = rowsOf(echoed.out)
  assert.deepEqual([bad.status, bad.colo, bad.placement], [200, null, null])

  const [good] = rowsOf((await sample(`http://${origin}/`)).out)
  assert.deepEqual([good.colo, good.placement], ['NRT', 'remote-SJC'])
  assert.ok(good.endedAt >= good.at)
})

test('代理连不上时不保存代理地址与密码，也不把代理的 IP 当成被测地址', async () => {
  for (const proxy of [
    `http://fake-user:${PASSWORD}@127.0.0.1:1`,
    `http://fake-user:${PASSWORD}@127.0.0.1:bad`,
  ]) {
    const { code, output, out } = await probe('http://example.test/', { http_proxy: proxy })
    assert.equal(code, 0, output)
    assert.doesNotMatch(output + read(out), /fake-(user|password)|127\.0\.0\.1/)
    const [row] = rowsOf(out)
    assert.notEqual(row.exitCode, 0)
    assert.ok(row.error)
    assert.equal(row.ip, null)
  }
})

test('连接失败留下退出码、阶段、尝试的 IP 与 curl 的错误，不留连接过程', async () => {
  const [refused] = rowsOf((await probe('http://127.0.0.1:1/')).out)
  assert.deepEqual(
    [refused.exitCode, refused.stage, refused.triedIps, refused.status],
    [7, '连接', ['127.0.0.1'], null],
  )
  assert.match(refused.error, /connect/i)
  const [tls] = rowsOf((await probe(`https://${origin}/`)).out)
  assert.deepEqual([tls.exitCode, tls.stage, tls.ip], [35, '握手', '127.0.0.1'])
  assert.equal('trace' in tls, false)
})

test('--resolve 指定被测地址的 IP：代理接管域名解析时也能直连', async () => {
  const url = `http://resolve.invalid:${server.address().port}/`
  const entry = `resolve.invalid:${server.address().port}:127.0.0.1`
  const [row] = rowsOf((await probe(url, {}, ['--resolve', entry])).out)
  assert.deepEqual([row.exitCode, row.status, row.ip], [0, 200, '127.0.0.1'])
})

test('统计接口与网络错误不回显令牌', async () => {
  for (const error of ['graphql', 'network', 'text']) {
    const { code, output } = await report([hit('00:00:05')], { error })
    assert.equal(code, 1)
    assert.match(output, /读取 front 的统计失败/)
    assert.doesNotMatch(output, /fake-token/, error)
  }
})

test('本机 curl 配置不能让请求跟随跳转', async () => {
  const curlrc = join(dir, '.curlrc')
  writeFileSync(curlrc, 'location-trusted\n')
  try {
    const { out } = await sample(`http://${origin}/redirect`, ['--expect', 'login=307'])
    const [row] = rowsOf(out)
    assert.deepEqual([row.status, row.expectedStatus, otherHits], [307, 307, 0])
  } finally {
    rmSync(curlrc)
  }
})

test('拒绝带用户名密码或非 http(s) 的地址，且不回显', async () => {
  for (const url of [`http://fake-user:${PASSWORD}@${origin}/`, `ftp://${origin}/${PASSWORD}`])
    for (const { code, output } of [await sample(url), await probe(url)]) {
      assert.equal(code, 1)
      assert.match(output, /地址/)
      assert.doesNotMatch(output, /fake-(user|password)/)
    }
})

test('每个必经 Worker 都有唯一完整的统计行才分冷热', async () => {
  const result = await report([hit('00:00:05'), hit('00:01:05')], {
    front: [stat('00:00', 'NRT', 1, 0), stat('00:01', 'NRT', 3, 0)],
    main: [stat('00:00', 'SJC', 1, 9000), stat('00:01', 'SJC', 3, 0)],
  })
  assert.deepEqual(states(result), ['冷', '热'])
  assert.equal(result.rows[0].workers.main.startupMs, 9)
})

test('缺行、空值、无效计数、统计没到齐都是未知', async () => {
  const front = [0, 1, 2, 3].map((n) => stat(`00:0${n}`, 'NRT', n === 3 ? 1 : 2, 0))
  const result = await report(
    [hit('00:00:05'), hit('00:01:05'), hit('00:02:05'), hit('00:03:05'), hit('00:03:15')],
    { front, main: [stat('00:01', 'SJC', 2, null), stat('00:02', 'SJC', 0, 0)] },
  )
  assert.deepEqual(states(result), ['未知', '未知', '未知', '未知', '未知'])
  assert.match(result.output, /5 条未知.*同一采样文件重跑/)

  const late = await report(
    [hit('00:03:05'), hit('00:03:15', '00:03:16', { status: 302 })],
    { front },
    ['--script', 'page=front'],
  )
  assert.deepEqual(states(late), ['未知', '请求失败'])
})

test('跨分钟的样本是未知', async () => {
  const result = await report(
    [hit('00:00:59', '00:01:01')],
    { front: [stat('00:00', 'NRT', 1, 0), stat('00:01', 'NRT', 1, 0)] },
    ['--script', 'page=front'],
  )
  assert.deepEqual(states(result), ['未知'])
})

test('归属不明的请求碰到同一分钟时，另一条也是未知；没有重叠时照常分冷热', async () => {
  const stats = {
    front: [1, 2, 3].map((n) => stat(`00:0${n}`, 'NRT', 1, 0)),
    // 00:01 只到了前一条请求的统计
    main: [
      stat('00:01', 'SJC', 1, 9000),
      stat('00:02', 'SJC', 1, 4000),
      stat('00:03', 'SJC', 1, 0),
    ],
  }
  const later = [hit('00:01:05'), hit('00:02:05'), hit('00:03:05')]
  const failed = { exitCode: 28, status: null, colo: null }
  for (const [name, first, expected] of [
    ['跨分钟', hit('00:00:59', '00:01:01'), ['未知', '未知', '冷', '热']],
    ['跨分钟且超时', hit('00:00:59', '00:01:01', failed), ['请求失败', '未知', '冷', '热']],
    ['同一分钟内超时', hit('00:01:01', '00:01:03', failed), ['请求失败', '未知', '冷', '热']],
    ['跨过整分钟', hit('00:00:59', '00:02:01'), ['未知', '未知', '未知', '热']],
    ['没有结束时间', { ...hit('00:02:01'), endedAt: undefined }, ['未知', '冷', '未知', '未知']],
    ['没有重叠', hit('00:00:05'), ['未知', '冷', '冷', '热']],
  ])
    assert.deepEqual(states(await report([first, ...later], stats)), expected, name)

  // 未放置的 Worker：入口未知排除不了，入口不同可以排除
  for (const [colo, expected] of [
    [null, '未知'],
    ['ICN', '冷'],
  ]) {
    const result = await report(
      [hit('00:00:59', '00:01:01', { colo }), hit('00:01:05')],
      { front: [stat('00:01', 'NRT', 1, 9000)] },
      ['--script', 'page=front'],
    )
    assert.deepEqual(states(result), ['未知', expected])
  }
})

test('同一分钟打到不同入口数据中心时各自对应', async () => {
  const result = await report(
    [hit('00:00:05'), hit('00:00:15', '00:00:16', { colo: 'ICN' })],
    { front: [stat('00:00', 'NRT', 1, 0), stat('00:00', 'ICN', 1, 1500)] },
    ['--script', 'page=front'],
  )
  assert.deepEqual(states(result), ['热', '冷'])
})

test('放置后有多个机房、多个版本，或与响应头的机房不同时是未知', async () => {
  const result = await report(
    [hit('00:00:05'), hit('00:01:05'), hit('00:02:05', '00:02:06', { placement: 'remote-SEA' })],
    {
      front: [0, 1, 2].map((n) => stat(`00:0${n}`, 'NRT', 1, 0)),
      main: [
        stat('00:00', 'SJC', 1, 0),
        stat('00:00', 'SEA', 1, 0),
        stat('00:01', 'SJC', 1, 0),
        stat('00:01', 'SJC', 1, 0, 'v2'),
        stat('00:02', 'SJC', 1, 0),
      ],
    },
  )
  assert.deepEqual(states(result), ['未知', '未知', '未知'])
})

test('状态码不符合预期或缺失算失败，声明了跳转才接受跳转', async () => {
  const result = await report(
    [
      hit('00:00:05', '00:00:06', { status: 302 }),
      hit('00:01:05', '00:01:06', { status: null }),
      hit('00:02:05', '00:02:06', { status: 302, expectedStatus: 302 }),
    ],
    { front: [0, 1, 2].map((n) => stat(`00:0${n}`, 'NRT', 1, 0)) },
    ['--script', 'page=front'],
  )
  assert.deepEqual(states(result), ['请求失败', '请求失败', '热'])
})

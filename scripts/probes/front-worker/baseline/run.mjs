#!/usr/bin/env node
// 首字节基线（design 7.2）：甲、乙、丙用同一份脚本。用法见 README.md。
// 每条结果都是脱敏后的记录；冷热由 report 按 Cloudflare 的启动统计判定，这里不猜。
import { appendFileSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { parseArgs, parseEnv } from 'node:util'
import {
  classify,
  classifyColdBySecond,
  percentile,
  ROW_LIMIT,
  readSecret,
  startupRows,
  startupSecondRows,
} from '../lib.mjs'
import { failedSignIn, measurePage, PAGES, signInFlow, TARGET } from './measure.js'

const CITIES = { tokyo: 'NRT', seoul: 'ICN', frankfurt: 'FRA', local: null }
const FLOW = [
  'login-submit',
  'app-redirect',
  'workbench',
  'impersonation',
  'get-session',
  'notifications',
]

const [command, ...args] = process.argv.slice(2)
const { values } = parseArgs({
  args,
  options: {
    dir: { type: 'string' },
    phase: { type: 'string' },
    cities: { type: 'string', default: 'tokyo,seoul' },
    targets: { type: 'string', default: Object.keys(PAGES).join(',') },
    minutes: { type: 'string', default: '3' },
    n: { type: 'string', default: '20' },
    // 统计每分钟会少记约 2%，少一条整分钟就判不出冷热；每城每分钟约 40 次时合格的最多
    interval: { type: 'string', default: '1500' },
    // 登录流程两次开始之间的毫秒数；同一账号每分钟不能超过 10 次登录
    'flow-interval': { type: 'string', default: '7500' },
    // 预期的执行机房，如 SEA；写 off 表示不放置。与响应头不符就停
    'expect-placement': { type: 'string' },
    version: { type: 'string' },
    main: { type: 'string', default: 'web-staging' },
    front: { type: 'string' },
    placed: { type: 'boolean', default: false },
    since: { type: 'string' },
    'worker-version': { type: 'string' },
    'front-version': { type: 'string' },
  },
})
if (!values.dir) throw new Error('需要 --dir 结果目录')
const cities = values.cities.split(',')
const targets = values.targets.split(',')
const commands = { hot, burst, flow, limit, report, startup }
if (!Object.hasOwn(commands, command))
  throw new Error('用法：run.mjs hot|burst|flow|limit|report|startup …')

const sampling = !['report', 'startup'].includes(command)
let account
let secrets = []
let out
if (sampling) {
  if (!values.phase) throw new Error('需要 --phase 甲|乙|丙')
  const unknown = cities.filter((city) => !Object.hasOwn(CITIES, city))
  if (unknown.length > 0) throw new Error(`没有这个城市：${unknown.join('、')}`)
  if (command === 'flow') account = readAccount()
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  out = join(values.dir, `${stamp}-${command}-${cities.join('+')}.jsonl`)
  writeFileSync(out, '')
  await checkVersion()
}
await commands[command]()
if (sampling) {
  await checkVersion()
  console.log(out)
}

/** 预发验收账号，只读入内存；写结果时另做一次替换兜底 */
function readAccount() {
  const file = readSecret({ env: 'STAGING_ENV_FILE' }, '账号文件位置')
  const env = parseEnv(readFileSync(file, 'utf8'))
  const { STAGING_USER_EMAIL: email, STAGING_USER_PASSWORD: password } = env
  if (!email || !password)
    throw new Error('账号文件里缺 STAGING_USER_EMAIL 或 STAGING_USER_PASSWORD')
  secrets = [email, password]
  return { email, password }
}

function record(item) {
  let line = JSON.stringify({ phase: values.phase, mode: command, ...item })
  for (const secret of secrets) line = line.replaceAll(secret, '[已隐藏]')
  appendFileSync(out, `${line}\n`)
}

/** 在某个城市测一次；探针本身失败时记一条失败，不中断 */
async function measure(city, target) {
  const flow = target === 'flow' ? `${city}-${Date.now()}` : undefined
  const save = (samples, executionColo) => {
    for (const sample of samples) record({ city, executionColo, flow, ...sample })
    const failed = samples.filter((item) => item.status !== item.expectedStatus)
    for (const item of failed) console.log(`${city} ${item.target} ${item.status ?? item.error}`)
    return samples
  }
  if (city === 'local') {
    try {
      return save(await (target === 'flow' ? signInFlow(account) : measurePage(target)), '本机')
    } catch (error) {
      // 本机连接偶尔在握手时断开：记一条失败，不丢掉整批
      record({ city, target, flow, probeError: String(error.message).slice(0, 200) })
      console.log('local 连接失败')
      return []
    }
  }
  const token = readFileSync(
    readSecret({ env: 'FRONT_PROBE_TOKEN_FILE' }, '口令文件位置'),
    'utf8',
  ).trim()
  try {
    const response = await fetch(`https://tmp-front-baseline-${city}.saas-jobs.workers.dev/`, {
      method: 'POST',
      headers: { 'x-probe-token': token, 'content-type': 'application/json' },
      body: JSON.stringify({ target, ...(flow && { account }) }),
      signal: AbortSignal.timeout(60_000),
    })
    if (!response.ok) throw new Error(`探针返回 ${response.status}`)
    // 执行机房取探针自己响应头里的 cf-placement：remote-NRT
    return save(await response.json(), response.headers.get('cf-placement')?.slice(-3) ?? null)
  } catch (error) {
    const reason = error instanceof SyntaxError ? '返回内容不是 JSON' : error.message
    record({ city, target, flow, probeError: reason.slice(0, 200) })
    console.log(`${city} 探针失败`)
    return []
  }
}

/** 开始与结束各核对一次线上版本；期间有人发布，这批数据不能用 */
async function checkVersion() {
  const at = new Date().toISOString()
  // 本机网络偶尔在握手时断开（实测），不能因此丢掉整批
  let response
  for (let attempt = 1; !response; attempt++) {
    response = await fetch(`${TARGET}/api/health`).catch((error) => {
      if (attempt === 5) throw error
    })
    if (!response) await sleep(3000)
  }
  const health = await response.json()
  // 本机的入口机房也在每批前后各记一次：出口变了，这批本机样本要剔除
  const localColo = response.headers.get('cf-ray')?.slice(-3)
  const placement = response.headers.get('cf-placement')
  record({
    event: 'version',
    at,
    version: health.version,
    workerVersion: health.workerVersionId,
    frontVersion: health.front?.workerVersionId,
    placement,
    localColo,
  })
  const expected = values['expect-placement']
  if (expected && (placement?.slice(-3) ?? 'off') !== expected)
    throw new Error(`放置状态不符：${placement}`)
  if (values.version && health.version !== values.version)
    throw new Error(`线上版本是 ${health.version}，不是 ${values.version}`)
}

/** 热：每个城市依次请求各地址。先发几次把程序叫醒，再从整分开始，一分钟内没有启动的才算热 */
async function hot() {
  await Promise.all(
    cities.map(async (city, index) => {
      await sleep(index * 200)
      const end = Date.now() + 8000
      while (Date.now() < end) {
        const next = sleep(1000)
        await measure(city, targets[0])
        await next
      }
    }),
  )
  await sleep(60_000 - (Date.now() % 60_000) + 1000)
  const end = Date.now() + Number(values.minutes) * 60_000 - 3000
  await Promise.all(
    cities.map(async (city, index) => {
      // 各城市错开，且不在每分钟最后 2 秒发出，避免跨分钟
      await sleep((index * Number(values.interval)) / cities.length)
      for (let i = 0; Date.now() < end; i++) {
        if (Date.now() % 60_000 > 58_000) await sleep(60_000 - (Date.now() % 60_000) + 100)
        const next = sleep(Number(values.interval))
        await measure(city, targets[i % targets.length])
        await next
      }
    }),
  )
}

/**
 * 冷：闲置约 20 分钟后，每个城市每秒最多发一次、连发 `--n` 次，落到还没启动的机器上就是冷的。
 * 在每秒开头发出，让采样与统计落在同一秒；上一次没回来就跳到下一秒，同一秒不会有两条。
 */
async function burst() {
  await Promise.all(
    cities.map(async (city) => {
      for (let i = 0; i < Number(values.n); i++) {
        await sleep(1000 - (Date.now() % 1000) + 50)
        await measure(city, targets[i % targets.length])
      }
    }),
  )
}

/** 登录提交与工作台首屏：各城市轮流，同一账号不同时登录；两个城市时每城每分钟 3–4 次，低于限流 */
async function flow() {
  for (const city of cities) for (let i = 0; i < 5; i++) await measure(city, 'pricing')
  for (let round = 0; round < Number(values.n); round++) {
    for (const city of cities) {
      // 一次流程约 4–6 秒；离整分太近就等下一分钟，跨分钟的请求判不出冷热
      if (Date.now() % 60_000 > 50_000) await sleep(60_000 - (Date.now() % 60_000) + 300)
      const next = sleep(Number(values['flow-interval']))
      await measure(city, 'flow')
      await next
    }
  }
}

/** 限流：一个不存在的邮箱，上一次返回后立即发下一次，共 26 次，全部落在同一分钟 */
async function limit() {
  const email = `front-baseline-${crypto.randomUUID()}@example.com`
  secrets = [email]
  await sleep(60_000 - (Date.now() % 60_000) + 500)
  for (let attempt = 1; attempt <= 26; attempt++) {
    const sample = await failedSignIn(email, 'not-a-real-password')
    record({ city: 'local', executionColo: '本机', attempt, ...sample })
    console.log(attempt, sample.at.slice(14, 23), sample.colo, sample.status, sample.limiter ?? '')
  }
}

async function report() {
  const records = readdirSync(values.dir)
    .filter((name) => /^\d{4}-.*\.jsonl$/.test(name))
    .flatMap((name) => readFileSync(join(values.dir, name), 'utf8').split('\n'))
    .filter(Boolean)
    .map((line) => JSON.parse(line))
  const samples = records.filter((item) => item.target && !item.probeError)
  const names = [...new Set(samples.map((item) => item.target))]
  // 乙、丙的五个页面由前置直接返回，其余都要再经过主 Worker
  const scripts = new Map(
    names.map((name) => [
      name,
      !values.front
        ? [values.main]
        : Object.hasOwn(PAGES, name) && name !== 'pricing' // 定价页 #832 起由主 Worker 直出
          ? [values.front]
          : [values.front, values.main],
    ]),
  )
  const token = readSecret({ keychain: 'cloudflare-api-token' }, ' Cloudflare 令牌')
  const id = readSecret({ env: 'CLOUDFLARE_ACCOUNT_ID' }, '账号')
  const times = samples.map((item) => Date.parse(item.at))
  const from = new Date(Math.min(...times) - 60_000).toISOString()
  const to = new Date(Math.max(...times) + 60_000).toISOString()
  const rows = new Map(
    await Promise.all(
      [...new Set([...scripts.values()].flat())].map(async (script) => [
        script,
        await startupRows({ account: id, token, script, from, to }),
      ]),
    ),
  )
  const seconds = new Map(
    await Promise.all(
      [...rows.keys()].map(async (script) => [
        script,
        await startupSecondRows({ account: id, token, script, from, to }),
      ]),
    ),
  )
  // 主 Worker 的版本来自每批前后读到的健康接口；前置的版本健康接口不给，要用参数写明
  const mainVersions = new Set(records.map((item) => item.workerVersion).filter(Boolean))
  if (mainVersions.size !== 1) throw new Error('这个目录里主 Worker 不止一个版本，请分目录汇总')
  if (values.front && !values['front-version']) throw new Error('有前置时需要 --front-version')
  const versions = new Map([
    [values.main, [...mainVersions][0]],
    [values.front, values['front-version']],
  ])
  const placed = values.placed ? [values.main] : []
  const judged = samples.map((item) => {
    const result = classify(item, samples, { scripts, rows, placed })
    const cold = classifyColdBySecond(item, samples, { scripts, rows: seconds, placed, versions })
    // 热仍按整分钟判；冷以按秒的结果为准，整分钟判不出的也能认出来
    if (cold) return { ...item, ...result, state: '冷', startupMs: cold }
    return { ...item, ...result, state: result.state === '冷' ? '未知' : result.state }
  })
  writeFileSync(
    join(values.dir, 'classified.jsonl'),
    judged.map((item) => `${JSON.stringify(item)}\n`).join(''),
  )

  const cells = new Map()
  const add = (item, target, state, ms) => {
    const colos = `${item.executionColo}→${item.colo}`
    const key = [item.phase, item.city, target, state].join('|')
    const cell = cells.get(key) ?? { list: [], colos: new Set() }
    cell.list.push(ms)
    cell.colos.add(colos)
    cells.set(key, cell)
  }
  for (const item of judged.filter((entry) => entry.mode !== 'limit')) {
    add(item, item.target, item.state, item.waitMs)
    // 流程每分钟只有几次，另列一行不分冷热的全部成功样本
    if (item.flow && item.state !== '请求失败') add(item, item.target, '不分冷热', item.waitMs)
  }
  // 工作台首屏：从请求页面到三个接口全部返回；整段都热才算热
  for (const steps of Map.groupBy(
    judged.filter((item) => item.flow),
    (item) => item.flow,
  ).values()) {
    const find = (name) => steps.find((item) => item.target === name && item.status !== null)
    if (!FLOW.every(find)) continue
    const last = Math.max(...FLOW.map((name) => Date.parse(find(name).endedAt)))
    for (const [name, first] of [
      ['工作台首屏（页面＋接口）', 'workbench'],
      ['登录到工作台首屏', 'login-submit'],
    ]) {
      const states = FLOW.slice(FLOW.indexOf(first)).map((step) => find(step).state)
      const state = ['请求失败', '未知', '冷'].find((value) => states.includes(value)) ?? '热'
      add(find(first), name, state, last - Date.parse(find(first).at))
      if (state !== '请求失败')
        add(find(first), name, '不分冷热', last - Date.parse(find(first).at))
    }
  }
  const lines = [
    '| 状态 | 城市 | 项目 | 冷热 | n | 中位数 ms | p75 ms | 探针执行→预发入口 |',
    '|---|---|---|---|---|---|---|---|',
  ]
  for (const [key, { list, colos }] of [...cells].sort(([a], [b]) => a.localeCompare(b))) {
    const p = (q) => Math.round(percentile(list.filter(Number.isFinite), q) ?? Number.NaN)
    lines.push(
      `| ${key.split('|').join(' | ')} | ${list.length} | ${p(0.5)} | ${p(0.75)} | ${[...colos].join(' ')} |`,
    )
  }
  writeFileSync(join(values.dir, 'table.md'), `${lines.join('\n')}\n`)
  console.log(lines.join('\n'))
}

/**
 * 启动 CPU：按秒读统计（只读），只取那一秒恰好一次请求且有启动的行，一行就是一次启动。
 * 包含所有访问者和机房；`--worker-version` 是 Worker 版本号，不是提交。
 */
async function startup() {
  if (!values.since || !values['worker-version'])
    throw new Error('需要 --since 开始时间（ISO）与 --worker-version')
  const token = readSecret({ keychain: 'cloudflare-api-token' }, ' Cloudflare 令牌')
  const variables = {
    account: readSecret({ env: 'CLOUDFLARE_ACCOUNT_ID' }, '账号'),
    script: values.main,
    version: values['worker-version'],
    from: values.since,
  }
  const query = `query($account:string!,$script:string!,$version:string!,$from:Time!){viewer{accounts(filter:{accountTag:$account}){workersInvocationsAdaptive(limit:${ROW_LIMIT},orderBy:[datetime_ASC],filter:{scriptName:$script,scriptVersion:$version,datetime_geq:$from}){dimensions{datetime coloCode} sum{requests startupCpuTimeUs}}}}}`
  const response = await fetch('https://api.cloudflare.com/client/v4/graphql', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ query, variables }),
  })
  const rows = (await response.json()).data?.viewer?.accounts?.[0]?.workersInvocationsAdaptive
  if (!rows || rows.length >= ROW_LIMIT)
    throw new Error(`统计读取失败或超过 ${ROW_LIMIT} 行，请缩短时间段`)
  const single = rows.filter(({ sum }) => sum.requests === 1 && sum.startupCpuTimeUs > 0)
  const result = {
    script: values.main,
    from: values.since,
    to: new Date().toISOString(),
    n: single.length,
    p50: percentile(
      single.map(({ sum }) => sum.startupCpuTimeUs / 1000),
      0.5,
    ),
    p75: percentile(
      single.map(({ sum }) => sum.startupCpuTimeUs / 1000),
      0.75,
    ),
    colos: Object.fromEntries(
      [...Map.groupBy(single, ({ dimensions }) => dimensions.coloCode)].map(([colo, list]) => [
        colo,
        list.length,
      ]),
    ),
  }
  writeFileSync(
    join(values.dir, `startup-${values.main}.json`),
    `${JSON.stringify(result, null, 2)}\n`,
  )
  console.log(result)
}

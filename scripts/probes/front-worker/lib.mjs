// 前置 Worker 测量的共用部分：用 curl 每次新建连接、读取凭据、写结果、按时间对应启动 CPU。
import { execFileSync, spawn } from 'node:child_process'
import { appendFileSync, writeFileSync } from 'node:fs'
import { isIP } from 'node:net'

const ms = (seconds) => Math.round((seconds ?? 0) * 1000 * 10) / 10

/** 解析 `--选项 名称=值`；出错时不回显内容，值里可能有凭据 */
export function parsePairs(values, option) {
  return (values ?? []).map((value) => {
    const at = value.indexOf('=')
    if (at < 1 || at === value.length - 1) throw new Error(`--${option} 应写成 名称=值`)
    return [value.slice(0, at), value.slice(at + 1)]
  })
}

/** 被测地址只允许 http/https，且不带用户名密码 */
export function parseTargets(values) {
  return parsePairs(values, 'target').map(([name, value]) => {
    const url = URL.canParse(value) ? new URL(value) : null
    if (!url || !['http:', 'https:'].includes(url.protocol))
      throw new Error(`${name} 的地址无效：只支持 http 与 https`)
    if (url.username || url.password) throw new Error(`${name} 的地址不能带用户名或密码`)
    return [name, url.href]
  })
}

/** 凭据只来自环境变量或 macOS 钥匙串；取不到时只报名称 */
export function readSecret({ env, keychain }, label) {
  if (env && process.env[env]) return process.env[env]
  if (keychain) {
    try {
      const value = execFileSync('security', ['find-generic-password', '-s', keychain, '-w'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim()
      if (value) return value
    } catch {
      // 不转述 security 的输出
    }
  }
  const sources = [env && `环境变量 ${env}`, keychain && `钥匙串 ${keychain}`].filter(Boolean)
  throw new Error(`没有取到${label}：${sources.join('、')}`)
}

/** 逐行写 JSON；写入前把已知凭据替换掉，作为最后一道防线 */
export function createRecorder(file, secrets = []) {
  if (file) writeFileSync(file, '')
  const known = secrets.filter(Boolean).flatMap((secret) => {
    const escaped = JSON.stringify(secret).slice(1, -1)
    return escaped === secret ? [secret] : [secret, escaped]
  })
  return (record) => {
    let line = JSON.stringify(record)
    for (const secret of known) line = line.replaceAll(secret, '[已隐藏]')
    if (file) appendFileSync(file, `${line}\n`)
    return JSON.parse(line)
  }
}

const quote = (value) =>
  `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n')}"`

const PROXY_ENV = ['http_proxy', 'https_proxy', 'HTTPS_PROXY', 'all_proxy', 'ALL_PROXY']

/** 只留 curl 自己的错误信息首行，去掉代理地址与地址里的用户信息 */
function safeError(message) {
  let text = String(message || 'curl 没有给出原因').split('\n')[0]
  for (const proxy of PROXY_ENV.map((name) => process.env[name]).filter(Boolean)) {
    text = text.replaceAll(proxy, '[代理]')
    const address = proxy.includes('://') ? proxy : `http://${proxy}`
    const host = URL.canParse(address) && new URL(address).hostname.replace(/^\[|\]$/g, '')
    if (host) text = text.replaceAll(host, '[代理]').replace(/\[代理\](:| port )\d+/g, '[代理]')
  }
  return text.replace(/\S*@/g, '[已隐藏]@').slice(0, 300)
}

const HANDSHAKE_CODES = [35, 51, 53, 54, 58, 59, 60, 64, 66, 77, 80, 82, 83, 90, 91]

/** 失败停在哪一步：先看 curl 退出码，其余按已完成的计时判断 */
function failedStage(code, url, info) {
  if (code === 5 || code === 6) return '解析'
  if (code === 7) return '连接'
  if (HANDSHAKE_CODES.includes(code)) return '握手'
  // 没有任何计时：参数错误等，请求没有开始
  if (!info.time_total) return null
  if (!info.time_namelookup) return '解析'
  if (!info.time_connect) return '连接'
  if (url.startsWith('https:') && !info.time_appconnect) return '握手'
  return info.time_starttransfer ? '传输' : '等待首字节'
}

/**
 * 发一次请求，必定新建连接（每次一个 curl 进程），不跟随跳转。Cookie 与请求体经标准输入传给 curl，不出现在进程参数里。
 * 响应内容一律不可信：只取状态码、计时，以及格式合格的 cf-ray、cf-placement；curl 的连接过程只用来取尝试过的 IP。
 */
export function request(url, options = {}) {
  const args = [
    // 必须是首个参数：不读本机 .curlrc，否则它能改成跟随跳转并把凭据带到别的站
    '--disable',
    '--proto',
    '=http,https',
    '--globoff',
    '--silent',
    '--show-error',
    '--verbose',
    '--output',
    '/dev/null',
    '--max-time',
    String(options.maxTime ?? 30),
    '--write-out',
    '%{json}\n%header{cf-ray}\n%header{cf-placement}',
    ...(options.bypassProxy ? ['--noproxy', '*'] : []),
    ...(options.interface ? ['--interface', options.interface] : []),
    ...(options.resolve ?? []).flatMap((entry) => ['--resolve', entry]),
    ...(options.ipVersion ? [`-${options.ipVersion}`] : []),
    '--config',
    '-',
  ]
  const config = [`url = ${quote(url)}`]
  if (options.cookie) config.push(`header = ${quote(`Cookie: ${options.cookie}`)}`)
  if (options.body !== undefined)
    config.push(
      'request = "POST"',
      `header = ${quote('Content-Type: application/json')}`,
      `header = ${quote(`Origin: ${new URL(url).origin}`)}`,
      `data-raw = ${quote(options.body)}`,
    )
  const at = new Date().toISOString()
  return new Promise((resolve, reject) => {
    const child = spawn('curl', args, { stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk))
    child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk))
    child.on('error', reject)
    child.on('close', (code) => {
      const endedAt = new Date().toISOString()
      const [json, ray = '', placement = ''] = stdout.split('\n')
      let info = {}
      try {
        info = JSON.parse(json)
      } catch {
        // 参数错误等情况 curl 不输出 JSON，退出码仍会记录
      }
      const failed = code !== 0
      const connected = info.time_appconnect || info.time_connect
      // 旧版 curl 没有这个字段，记未知
      const proxyUsed = info.proxy_used === undefined ? null : Boolean(info.proxy_used)
      // 可能经过代理时，curl 给出的是代理的 IP，不能当成被测地址的；失败时 proxy_used 不可靠
      const direct =
        options.bypassProxy ||
        !PROXY_ENV.some((name) => process.env[name]) ||
        (!failed && proxyUsed === false)
      const tried = [...stderr.matchAll(/^\*\s+Trying \[?([\da-f.:]+?)\]?:\d+\.\.\./gm)]
        .map(([, ip]) => ip)
        .filter((ip) => isIP(ip))
      resolve({
        at,
        endedAt,
        url: url.replace(/[?#].*$/, ''),
        exitCode: code,
        stage: failed ? failedStage(code, url, info) : null,
        error: failed ? safeError(info.errormsg) : null,
        status: info.http_code || null,
        httpVersion: Number(info.http_version) > 0 ? info.http_version : null,
        // 握手失败时 curl 的 remote_ip 为空，取它最后尝试的地址
        ip: (direct && (info.remote_ip || tried.at(-1))) || null,
        triedIps: direct ? tried : null,
        proxyUsed,
        colo: /^[\da-f]{16}-([A-Z]{3})$/.exec(ray.trim())?.[1] ?? null,
        placement: /^(?:local|remote)-[A-Z]{3}$/.exec(placement.trim())?.[0] ?? null,
        dnsMs: ms(info.time_namelookup),
        connectMs: ms(info.time_connect),
        // 握手未完成时 curl 记 0；与「0 毫秒」区分开
        tlsMs: info.time_appconnect ? ms(info.time_appconnect - info.time_connect) : null,
        // 首字节统一扣除解析、连接与握手
        waitMs: info.time_starttransfer ? ms(info.time_starttransfer - connected) : null,
        totalMs: ms(info.time_total),
      })
    })
    child.stdin.on('error', () => {})
    child.stdin.end(config.join('\n'))
  })
}

export function percentile(values, p) {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const index = (sorted.length - 1) * p
  const low = sorted[Math.floor(index)]
  return Math.round((low + (sorted[Math.ceil(index)] - low) * (index % 1)) * 10) / 10
}

export const summary = (values) => ({
  n: values.length,
  p50: percentile(values, 0.5),
  p75: percentile(values, 0.75),
})

/** Cloudflare 一次最多返回的行数；到顶说明结果被截断，不能用来下结论 */
export const ROW_LIMIT = 5000

const QUERY = `query($account:string!,$script:string!,$from:Time!,$to:Time!){viewer{accounts(filter:{accountTag:$account}){workersInvocationsAdaptive(limit:${ROW_LIMIT},orderBy:[datetimeMinute_ASC],filter:{scriptName:$script,datetime_geq:$from,datetime_leq:$to}){dimensions{datetimeMinute coloCode scriptVersion} sum{requests startupCpuTimeUs}}}}}`

const matching = (value, pattern) =>
  typeof value === 'string' && pattern.test(value) ? value : null

/**
 * 读取某个 Worker 每分钟、每个数据中心、每个版本的请求数与启动 CPU（只读）。
 * 出错时只给状态码与固定说明：接口返回的原文和网络错误都可能带出令牌。不合格的值记 null，由 classify 判为未知。
 */
export async function startupRows({ account, token, script, from, to }) {
  const fail = (reason) => new Error(`读取 ${script} 的统计失败：${reason}`)
  let response
  try {
    response = await fetch('https://api.cloudflare.com/client/v4/graphql', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ query: QUERY, variables: { account, script, from, to } }),
    })
  } catch {
    throw fail('请求没有完成，请检查网络与令牌格式')
  }
  if (!response.ok) throw fail(`HTTP ${response.status}`)
  const result = await response.json().catch(() => null)
  if (result?.errors?.length)
    throw fail(`HTTP ${response.status}，接口报告查询错误，请检查账号与令牌权限`)
  const rows = result?.data?.viewer?.accounts?.[0]?.workersInvocationsAdaptive
  if (!Array.isArray(rows)) throw fail(`HTTP ${response.status}，返回内容不是预期格式`)
  if (rows.length >= ROW_LIMIT) throw fail(`达到 ${ROW_LIMIT} 行上限，请缩短时间段`)
  return rows.map((row) => {
    const { datetimeMinute, coloCode, scriptVersion } = row?.dimensions ?? {}
    const { requests, startupCpuTimeUs } = row?.sum ?? {}
    const minute = matching(datetimeMinute, /^\d{4}-\d\d-\d\dT\d\d:\d\d:00Z$/)
    if (!minute) throw fail(`HTTP ${response.status}，返回内容不是预期格式`)
    return {
      minute: minute.slice(0, 16),
      colo: matching(coloCode, /^[A-Z]{3}$/),
      version: matching(scriptVersion, /^[\w-]{1,64}$/),
      requests: Number.isInteger(requests) && requests > 0 ? requests : null,
      startupMs:
        Number.isFinite(startupCpuTimeUs) && startupCpuTimeUs >= 0 ? startupCpuTimeUs / 1000 : null,
    }
  })
}

const minuteOf = (sample) => sample.at.slice(0, 16)
const withinMinute = (sample) => sample.endedAt?.slice(0, 16) === minuteOf(sample)
const succeeded = (sample) =>
  sample.exitCode === 0 && sample.status === (sample.expectedStatus ?? 200)

/** 一次请求在一个必经 Worker 上是冷是热；找不到唯一、完整的统计行就是未知，不猜 */
function classifyWorker(sample, samples, { script, scripts, rows, placed }) {
  const unknown = (reason) => ({ state: '未知', reason })
  if (!placed && !sample.colo) return unknown('没有入口数据中心')
  const minute = minuteOf(sample)
  // 数据中心缺失的行也算进来，让它破坏「唯一」
  const matched = rows.filter(
    (row) => row.minute === minute && (placed || !row.colo || row.colo === sample.colo),
  )
  if (matched.length === 0) return unknown('没有统计行')
  if (matched.length > 1) return unknown('统计行不唯一')
  const [{ colo, version, requests, startupMs }] = matched
  if (!colo || !version || requests === null || startupMs === null) return unknown('统计值无效')
  // 设了运行位置的 Worker 不在入口执行；响应头给出的执行机房与统计不同，说明不是同一次
  if (placed && sample.placement && sample.placement.slice(-3) !== colo)
    return unknown('执行机房对不上')
  // 采样里可能落在这一行的请求：起止窗口碰到这一分钟（没有结束时间就当一直没结束），机房也排除不了
  const nearby = samples.filter(
    (other) =>
      scripts.get(other.target).includes(script) &&
      minuteOf(other) <= minute &&
      minute <= (other.endedAt?.slice(0, 16) ?? minute) &&
      (placed || !other.colo || other.colo === sample.colo),
  )
  // 有响应、整个落在这一分钟、机房明确的才肯定算在这一行；状态码不符的也算
  const certain = (other) =>
    other.exitCode === 0 && other.status !== null && withinMinute(other) && (placed || other.colo)
  if (!nearby.every(certain)) return unknown('同一分钟有归属不明的请求')
  if (requests < nearby.length) return unknown('统计没有到齐')
  if (startupMs === 0) return { state: '热', colo, version }
  if (requests === 1) return { state: '冷', startupMs, colo, version }
  return unknown('该分钟有启动，但不止一次请求')
}

/**
 * 判定一次请求的冷热。`scripts` 是每个地址必经的 Worker，每个都判得出才算数：
 * 有一个冷就是冷，全部热才是热，有一个未知则整条未知。
 */
export function classify(sample, samples, { scripts, rows, placed }) {
  if (!succeeded(sample)) return { state: '请求失败', workers: {} }
  if (!withinMinute(sample)) return { state: '未知', reason: '跨分钟', workers: {} }
  const workers = Object.fromEntries(
    scripts.get(sample.target).map((script) => [
      script,
      classifyWorker(sample, samples, {
        script,
        scripts,
        rows: rows.get(script),
        placed: placed.includes(script),
      }),
    ]),
  )
  const states = Object.values(workers).map(({ state }) => state)
  const state = states.includes('未知') ? '未知' : states.includes('冷') ? '冷' : '热'
  return { state, workers }
}

const SECOND_QUERY = `query($account:string!,$script:string!,$from:Time!,$to:Time!){viewer{accounts(filter:{accountTag:$account}){workersInvocationsAdaptive(limit:${ROW_LIMIT},orderBy:[datetime_ASC],filter:{scriptName:$script,datetime_geq:$from,datetime_lt:$to}){dimensions{datetime coloCode scriptVersion} sum{requests startupCpuTimeUs}}}}}`

/** 同 startupRows，按秒分行；行数多，按小时分段读（只读） */
export async function startupSecondRows({ account, token, script, from, to }) {
  const HOUR = 3_600_000
  const starts = []
  for (let at = Date.parse(from); at < Date.parse(to); at += HOUR) starts.push(at)
  const parts = await Promise.all(
    starts.map(async (at) => {
      const end = Math.min(at + HOUR, Date.parse(to))
      const variables = {
        account,
        script,
        from: new Date(at).toISOString(),
        to: new Date(end).toISOString(),
      }
      const response = await fetch('https://api.cloudflare.com/client/v4/graphql', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ query: SECOND_QUERY, variables }),
      }).catch(() => null)
      const result = response?.ok ? await response.json().catch(() => null) : null
      const rows = result?.data?.viewer?.accounts?.[0]?.workersInvocationsAdaptive
      if (!Array.isArray(rows)) throw new Error(`按秒读取 ${script} 的统计失败`)
      if (rows.length >= ROW_LIMIT) throw new Error(`${script} 一小时内达到 ${ROW_LIMIT} 行上限`)
      return rows
    }),
  )
  return parts.flat().map(({ dimensions, sum }) => ({
    second: dimensions.datetime.slice(0, 19),
    colo: matching(dimensions.coloCode, /^[A-Z]{3}$/),
    version: matching(dimensions.scriptVersion, /^[\w-]{1,64}$/),
    requests: sum.requests,
    startupMs: Number.isFinite(sum.startupCpuTimeUs) ? sum.startupCpuTimeUs / 1000 : null,
  }))
}

/**
 * 按秒判冷（design 7.2）。每个必经 Worker 在同一秒、同一机房都恰好一行、一次请求、版本一致，
 * 这一秒的采样也只有这一条，且至少一个 Worker 有启动，才是冷；其余返回 null，不改原来的判定。不看耗时。
 */
export function classifyColdBySecond(sample, samples, { scripts, rows, placed, versions }) {
  if (!succeeded(sample) || !sample.colo) return null
  const second = sample.at.slice(0, 19)
  const startups = {}
  for (const script of scripts.get(sample.target)) {
    const anywhere = placed.includes(script)
    const same = samples.filter(
      (other) =>
        other.at.slice(0, 19) === second &&
        scripts.get(other.target).includes(script) &&
        (anywhere || !other.colo || other.colo === sample.colo),
    )
    const matched = rows
      .get(script)
      .filter((row) => row.second === second && (anywhere || !row.colo || row.colo === sample.colo))
    if (same.length !== 1 || matched.length !== 1) return null
    const [row] = matched
    if (!row.colo || row.requests !== 1 || row.startupMs === null) return null
    if (!versions.get(script) || row.version !== versions.get(script)) return null
    if (anywhere && sample.placement && sample.placement.slice(-3) !== row.colo) return null
    startups[script] = row.startupMs
  }
  return Object.values(startups).some((value) => value > 0) ? startups : null
}

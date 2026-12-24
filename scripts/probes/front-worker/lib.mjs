// 前置 Worker 测量的共用部分：用 curl 每次新建连接、读取凭据、写结果、按时间对应启动 CPU。
import { execFileSync, spawn } from 'node:child_process'
import { appendFileSync, writeFileSync } from 'node:fs'

/** curl 的 `%{json}` 里只取这些字段：本机地址等与结论无关的内容不落盘 */
const FIELDS = [
  'exitcode',
  'errormsg',
  'http_code',
  'http_version',
  'remote_ip',
  'proxy_used',
  'ssl_verify_result',
  'time_namelookup',
  'time_connect',
  'time_appconnect',
  'time_starttransfer',
  'time_total',
]

const ms = (seconds) => Math.round((seconds ?? 0) * 1000 * 10) / 10

/** 解析 `--target 名称=地址`；名称用于汇总，地址去掉查询串后再写入结果 */
export function parsePairs(values, option) {
  return (values ?? []).map((value) => {
    const at = value.indexOf('=')
    if (at < 1 || at === value.length - 1) throw new Error(`--${option} 应写成 名称=值：${value}`)
    return [value.slice(0, at), value.slice(at + 1)]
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

/** 逐行写 JSON；写入前把已知凭据替换掉，防止错误原文或响应头把它带出来 */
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

/**
 * 发一次请求，必定新建连接（每次一个 curl 进程）。Cookie 与请求体经标准输入传给 curl，不出现在进程参数里。
 * 失败时 `trace` 保留 curl 的连接过程（解析、握手、证书），去掉请求头与响应头。
 */
export function request(url, options = {}) {
  const args = [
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
      const [json, ray = '', placement = ''] = stdout.split('\n')
      let raw = {}
      try {
        raw = JSON.parse(json)
      } catch {
        // 参数错误等情况 curl 不输出 JSON，退出码与错误原文仍会记录
      }
      const info = Object.fromEntries(FIELDS.map((field) => [field, raw[field]]))
      const connected = info.time_appconnect || info.time_connect
      const failed = code !== 0
      resolve({
        at,
        url: url.replace(/[?#].*$/, ''),
        exitCode: code,
        error: failed ? (info.errormsg ?? 'curl 没有给出原因') : null,
        status: info.http_code || null,
        httpVersion: Number(info.http_version) > 0 ? info.http_version : null,
        // 握手失败时 curl 的 remote_ip 为空，从连接过程里取它尝试过的地址
        ip:
          info.remote_ip ||
          [...stderr.matchAll(/^\*\s+Trying (.+):\d+\.\.\./gm)].at(-1)?.[1] ||
          null,
        proxyUsed: Boolean(info.proxy_used),
        colo: ray.trim().split('-')[1] ?? null,
        placement: placement.trim() || null,
        dnsMs: ms(info.time_namelookup),
        connectMs: ms(info.time_connect),
        // 握手未完成时 curl 记 0；与「0 毫秒」区分开
        tlsMs: info.time_appconnect ? ms(info.time_appconnect - info.time_connect) : null,
        // 首字节统一扣除解析、连接与握手
        waitMs: info.time_starttransfer ? ms(info.time_starttransfer - connected) : null,
        totalMs: ms(info.time_total),
        ...(failed && { trace: stderr.split('\n').filter((line) => /^(\*|curl:)/.test(line)) }),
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

const QUERY = `query($account:string!,$script:string!,$from:Time!,$to:Time!){viewer{accounts(filter:{accountTag:$account}){workersInvocationsAdaptive(limit:${ROW_LIMIT},orderBy:[datetimeMinute_ASC],filter:{scriptName:$script,datetime_geq:$from,datetime_leq:$to}){dimensions{datetimeMinute coloCode scriptVersion status} sum{requests startupCpuTimeUs}}}}}`

/** 读取某个 Worker 每分钟、每个数据中心的请求数与启动 CPU（只读） */
export async function startupRows({ account, token, script, from, to }, fetchImpl = fetch) {
  const response = await fetchImpl('https://api.cloudflare.com/client/v4/graphql', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ query: QUERY, variables: { account, script, from, to } }),
  })
  if (!response.ok) throw new Error(`读取 ${script} 的统计失败：HTTP ${response.status}`)
  const { data, errors } = await response.json()
  if (errors?.length)
    throw new Error(`读取 ${script} 的统计失败：${errors.map((e) => e.message).join('；')}`)
  const rows = data.viewer.accounts[0]?.workersInvocationsAdaptive ?? []
  if (rows.length >= ROW_LIMIT)
    throw new Error(`${script} 的统计达到 ${ROW_LIMIT} 行上限，请缩短时间段`)
  return rows.map(({ dimensions, sum }) => ({
    minute: dimensions.datetimeMinute.slice(0, 16),
    colo: dimensions.coloCode,
    version: dimensions.scriptVersion,
    requests: sum.requests,
    startupMs: sum.startupCpuTimeUs / 1000,
  }))
}

/**
 * 判定一次请求碰到的是冷启动还是已启动的 Worker。统计只精确到分钟，所以：
 * 该分钟启动 CPU 为 0 → 热；该分钟只有这一次请求且启动 CPU 大于 0 → 冷；其余分不清，不采用。
 * 默认按入口数据中心对应；设了运行位置的 Worker（placed）不在入口执行，只按分钟对应。
 * 没有任何记录表示这次请求没有调用该 Worker（例如前置直接返回静态页）。
 */
export function classify(sample, rows, samplesInMinute, placed = false) {
  const minute = sample.at.slice(0, 16)
  const matched = rows.filter(
    (row) => row.minute === minute && (placed || row.colo === sample.colo),
  )
  if (matched.length === 0) return { state: '未调用' }
  const startupMs = matched.reduce((total, row) => total + row.startupMs, 0)
  const requests = matched.reduce((total, row) => total + row.requests, 0)
  const execution = { colo: matched[0].colo, version: matched[0].version }
  if (startupMs === 0) return { state: '热', ...execution }
  if (requests === 1 && samplesInMinute === 1) return { state: '冷', startupMs, ...execution }
  return { state: '分不清' }
}

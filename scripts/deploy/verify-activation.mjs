/**
 * 发布后核对线上跑的就是这次构建（计数、前置、主 Worker 与 jobs，docs/ci.md §4）：
 * 1. 每个 Worker 的当前部署只有一个版本且占 100%（拦住灰度分流残留）；
 * 2. 该版本就是这次 `wrangler deploy` 上传的版本（版本 ID 取自 WRANGLER_OUTPUT_FILE_PATH 写出的输出文件）；
 * 3. 同一次健康请求里：HTTP 200、数据库可用、web 的 Worker 版本 ID（version_metadata 绑定）与控制面一致
 *    （拦住域名指向别的 Worker）；有前置时，主与前置的提交、前置版本 ID 也要一致；
 * 4. 公开域名归前置；主 Worker 没有任何自定义域名、同 Zone 路由、workers.dev 地址与版本预览地址；
 * 5. 主 Worker 这个版本实际生效的运行位置与配置一致。
 * 全部通过后另取几次健康接口，报告实际执行机房（cf-placement）与查库耗时；缺失或偏离只警告。
 *
 * 目标提交没有 apps/web/wrangler.front.jsonc（旧结构）时跳过前置，改为核对域名已回到 web；
 * 没有 wrangler.limiter.jsonc 时跳过计数 Worker。
 *
 * 只读：控制面经 cloudflare-api.mjs 的 HTTP 客户端读当前部署，不调用 CLI，不写任何东西。
 * 边缘传播需要时间，整组检查有限次重试且有总时限；令牌被拒（401/403）不重试；全部失败时按问题类别给出排查提示。
 * 回滚到还没有 version_metadata 绑定的旧 tag 时不探测健康接口的版本字段（边缘上可能还是上一版带的 ID，会误报），
 * 只核对控制面；旧 tag 的完整提交仍由之前的健康检查（wait-healthy.mjs）核对。
 * 输出只含本次部署的 Worker 名、公开域名、已登记地区、百分比与校验过格式的版本 ID，不含令牌、账号 ID 与响应正文。
 */
import { appendFileSync, existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { isMain } from '../lib/is-main.mjs'
import { CloudflareApiError, createCloudflareApi } from './cloudflare-api.mjs'
import { placementReference, placementRegion, regionText } from './placement.mjs'
import {
  commitText,
  customDomains,
  errorText,
  ReleaseBlocked,
  readJson,
  routeCovers,
  routeText,
} from './release-target.mjs'

export const DEFAULT_ATTEMPTS = 6
export const DEFAULT_INTERVAL_MS = 10_000
/** 整段核对的总时限：重试、单次请求与等待都不超过它 */
export const DEFAULT_TIMEOUT_MS = 120_000

const isVersionId = (value) => /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value ?? '')
/** 日志只写格式正确的版本 ID */
const versionText = (value) => (isVersionId(value) ? value : '（格式不对）')

/** 总时限用完：不再发下一条请求 */
class OutOfTime extends Error {}

/** 从 wrangler 输出文件（每行一个 JSON）取最后一条 deploy 记录的 Worker 名与版本 ID。 */
export function parseUpload(text, label) {
  let found = null
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    let entry
    try {
      entry = JSON.parse(line)
    } catch {
      continue
    }
    if (
      entry?.type === 'deploy' &&
      isVersionId(entry.version_id) &&
      /^[a-z0-9_-]+$/i.test(entry.worker_name ?? '')
    )
      found = { workerName: entry.worker_name, versionId: entry.version_id }
  }
  if (!found)
    throw new ReleaseBlocked(
      `${label}：wrangler 输出文件里没有部署记录（需要 deploy 步骤设置 WRANGLER_OUTPUT_FILE_PATH）`,
    )
  return found
}

/** 控制面：当前部署须单一版本、100%、且是这次上传的版本。 */
async function checkWorker(api, label, upload, timeoutMs) {
  const deployment = await api.currentDeployment(upload.workerName, { timeoutMs })
  if (!deployment)
    return [{ kind: 'missing', text: `${label}（${upload.workerName}）没有部署记录` }]
  const versions = deployment.versions
  if (versions.length !== 1) {
    const split = versions
      .map((item) => `${versionText(item.versionId)} ${item.percentage}%`)
      .join('，')
    return [
      {
        kind: 'split',
        text: `${label}（${upload.workerName}）当前部署有 ${versions.length} 个版本分流：${split}`,
      },
    ]
  }
  const [only] = versions
  const problems = []
  if (only.percentage !== 100)
    problems.push({
      kind: 'split',
      text: `${label}（${upload.workerName}）当前版本只占 ${only.percentage}%`,
    })
  if (only.versionId !== upload.versionId)
    problems.push({
      kind: 'mismatch',
      text: `${label}（${upload.workerName}）当前版本 ${versionText(only.versionId)} 不是这次上传的 ${upload.versionId}`,
    })
  return problems
}

/**
 * 线上：同一次请求里 HTTP 200、数据库可用，且各版本与这次上传一致。
 * 给了 `sha` 时还核对提交；有前置时主与前置的提交和版本 ID 都要一致。
 */
async function checkHealth(fetchImpl, url, uploads, sha, timeoutMs) {
  let body = null
  let status = null
  try {
    const response = await fetchImpl(url, {
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
      headers: { 'cache-control': 'no-cache' },
    })
    status = response.status
    body = await response.json()
  } catch {
    // 不输出网络异常与响应正文
  }
  const problems = []
  const add = (text) => problems.push({ kind: 'health', text: `web 健康接口${text}` })
  if (status !== 200) add(`返回 HTTP ${status ?? '无响应'}，应为 200`)
  else if (body?.db?.status !== 'up') add('显示数据库不可用')
  const compare = (label, source, versionId) => {
    const reported = source?.workerVersionId
    if (typeof reported !== 'string')
      add(`没有返回${label} Worker 版本 ID（HTTP ${status ?? '无响应'}）`)
    else if (reported !== versionId)
      add(`返回的${label} Worker 版本 ${versionText(reported)} 与控制面 ${versionId} 不一致`)
    if (sha && source?.version !== sha)
      add(`返回的${label || ' web'} 提交 ${commitText(source?.version)} 不是本次提交`)
  }
  compare('', body, uploads.web.versionId)
  if (uploads.front) compare('前置', body?.front, uploads.front.versionId)
  return problems
}

/**
 * 每个域名都归 `owner`，且没有路由把它的流量截给别的 Worker。
 * 给了 `hidden`（主 Worker）时，这些域名所在 Zone 的全部路由都不能指向它，不论匹配哪个主机名。
 */
async function checkDomains(api, domains, owner, hidden, left) {
  const problems = []
  const zones = new Map()
  for (const host of domains) {
    const record = await api.workerDomain(host, { timeoutMs: left() })
    if (record?.service !== owner || !record.enabled)
      problems.push({
        kind: 'domain',
        text: `域名 ${host} 应归 ${owner}，现在${record ? (record.service === owner ? '已停用' : '归另一个 Worker') : '没有归任何 Worker'}`,
      })
    if (record) zones.set(record.zoneId, [...(zones.get(record.zoneId) ?? []), host])
  }
  for (const [zoneId, hosts] of zones)
    for (const { pattern, script } of await api.zoneRoutes(zoneId, { timeoutMs: left() })) {
      if (!script || script === owner) continue
      if (script === hidden)
        problems.push({ kind: 'exposed', text: `路由 ${routeText(pattern)} 直接指向主 Worker` })
      else
        for (const host of hosts.filter((item) => routeCovers(pattern, item)))
          problems.push({
            kind: 'domain',
            text: `路由 ${routeText(pattern)} 与 ${host} 相交，指向另一个 Worker，它优先于自定义域名`,
          })
    }
  return problems
}

/** 主 Worker 只能经前置访问：没有任何自定义域名、workers.dev 地址与版本预览地址。 */
async function checkPrivate(api, name, left) {
  const problems = []
  const add = (text) => problems.push({ kind: 'exposed', text: `主 Worker ${name} ${text}` })
  const domains = await api.serviceDomains(name, { remaining: left })
  if (domains.length) add(`还有自己的域名 ${domains.map((item) => item.hostname).join('、')}`)
  const exposure = await api.workerExposure(name, { timeoutMs: left() })
  if (!exposure) add('在控制面里不存在')
  if (exposure?.workersDev) add('的 workers.dev 地址没有关闭')
  if (exposure?.previewUrls) add('的版本预览地址没有关闭')
  return problems
}

async function checkPlacement(api, { workerName, versionId }, expected, timeoutMs) {
  const live = placementRegion(await api.versionPlacement(workerName, versionId, { timeoutMs }))
  if (live === expected) return []
  const text = (region) => (region === null ? '不是按地区设置' : regionText(region))
  return [
    {
      kind: 'placement',
      text: `主 Worker 的运行位置与配置不同：线上 ${text(live)}，配置 ${text(expected)}`,
    },
  ]
}

const HINTS = {
  missing:
    '控制面查不到部署：确认 CLOUDFLARE_ACCOUNT_ID 与 deploy 步骤用的是同一个账号，Worker 名与输出文件一致。',
  split:
    '当前部署在多个版本间分流（有人用过 wrangler versions deploy 做灰度，或分流没有收尾）：只读查看 `wrangler deployments status --name <Worker>`，确认后重跑本次发布，让这次的版本占 100%。',
  mismatch:
    '部署后又有别的部署覆盖了这次版本（另一条流水线或手工 wrangler deploy / rollback）：只读查看 `wrangler deployments list --name <Worker>` 的作者与时间，弄清是谁之后重跑本次发布或按回滚说明处理。',
  timeout:
    '核对超过总时限：Cloudflare API 或健康接口响应过慢，稍后只读重跑本脚本确认；不要在超时状态下直接放行。',
  domain:
    '公开域名没有交到应接手的 Worker：看这次部署的日志里域名是否更新成功；被别的 Worker 或路由占用时，先弄清是谁在用，再重跑本次发布。',
  exposed:
    '主 Worker 只能经前置访问：在 Cloudflare 控制台该 Worker 的 Settings › Domains & Routes 关掉列出的入口，并确认 apps/web/wrangler.jsonc 该环境写了 workers_dev: false、preview_urls: false 且没有 routes。',
  placement:
    '运行位置以 apps/web/wrangler.jsonc 该环境的 placement 为准：重跑本次发布；仍不一致时确认没有人在控制台改过。',
  health:
    '健康接口不正常，或 Worker 版本与控制面不一致：边缘传播通常一分钟内完成；持续不通过时先看数据库是否可用，再检查自定义域名是否绑到了别的 Worker，以及 web 的 version_metadata 绑定（CF_VERSION_METADATA）是否在该环境声明。',
}

const PERMISSION_HINT =
  'Cloudflare API 读取失败：令牌需要 Workers Scripts Read（发布令牌已有的 Workers Scripts Write 也可）；读路由另需域名所在 Zone 的 Workers Routes Read 或 Write。'

/**
 * 整组检查最多 `attempts` 次、间隔 `intervalMs`，总时长不超过 `timeoutMs`；返回进程退出码。
 * `checkHealthVersion` 为 false 时（回滚到没有 version_metadata 绑定的旧版本）不探测健康接口，只核对控制面。
 * `sha` 为本次提交，给了就与健康接口回报的提交比对。
 * `domains` 为本次应生效的公开域名，归 `uploads.front`，没有前置时归 `uploads.web`；
 * `placement` 为配置里的运行位置（placementRegion 的结果），undefined 时不核对。
 * jobs 与 web 必须来自各自的上传输出：两者 Worker 名或版本 ID 相同即拒绝（多半是两步读了同一份输出文件）。
 */
export async function verifyActivation({
  api,
  uploads,
  healthUrl,
  checkHealthVersion = true,
  sha,
  domains = [],
  placement,
  attempts = DEFAULT_ATTEMPTS,
  intervalMs = DEFAULT_INTERVAL_MS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  now = () => performance.now(),
  fetch: fetchImpl = globalThis.fetch,
  sleep = delay,
  write = console.error,
}) {
  const entries = Object.entries(uploads)
  const workers = new Set(entries.map(([, upload]) => upload.workerName))
  const versions = new Set(entries.map(([, upload]) => upload.versionId))
  if (workers.size !== entries.length || versions.size !== entries.length) {
    write(
      `::error::${entries.map(([label, upload]) => `${label}=${upload.workerName} ${upload.versionId}`).join('，')}：各 Worker 必须读自己那一步的上传输出（几个参数指向了同一份？）`,
    )
    return 1
  }
  const deadline = now() + timeoutMs
  // 唯一读钟处：每次发请求前算一次剩余时间，同一个值既决定还发不发，也作这次请求的限时；
  // 两次读钟之间不会再跨过截止时间。过了截止返回 0。
  const timeLeft = () => Math.max(0, Math.floor(deadline - now()))
  const probeHealth = checkHealthVersion && healthUrl && uploads.web
  let problems = []
  let attempt = 0
  let outOfTime = false
  const checks = entries.map(([label, upload]) => [
    label,
    (left) => checkWorker(api, label, upload, left()),
  ])
  if (domains.length)
    checks.push([
      '域名',
      (left) =>
        checkDomains(
          api,
          domains,
          (uploads.front ?? uploads.web).workerName,
          uploads.front && uploads.web?.workerName,
          left,
        ),
    ])
  if (uploads.front && uploads.web)
    checks.push(['主 Worker', (left) => checkPrivate(api, uploads.web.workerName, left)])
  if (placement !== undefined)
    checks.push(['运行位置', (left) => checkPlacement(api, uploads.web, placement, left())])
  while (attempt < attempts && !outOfTime) {
    attempt += 1
    problems = []
    for (const [label, check] of checks) {
      const left = timeLeft()
      if (left === 0) {
        outOfTime = true
        break
      }
      // 第一次请求沿用上面这次读钟；同一项里后续的请求再各读一次
      let first = true
      const remaining = () => {
        const rest = first ? left : timeLeft()
        first = false
        if (rest === 0) throw new OutOfTime()
        return rest
      }
      try {
        problems.push(...(await check(remaining)))
      } catch (error) {
        if (error instanceof OutOfTime) {
          outOfTime = true
          break
        }
        // 令牌无效或缺权限，重试也不会好：直接失败
        if (error instanceof CloudflareApiError && (error.status === 401 || error.status === 403)) {
          write(`::error::${label}：${error.message}`)
          write(`排查：${PERMISSION_HINT}`)
          return 1
        }
        problems.push({ kind: 'api', text: `${label}：${errorText(error)}` })
      }
    }
    if (!outOfTime && probeHealth) {
      const left = timeLeft()
      if (left === 0) outOfTime = true
      else
        problems.push(
          ...(await checkHealth(
            fetchImpl,
            healthUrl,
            uploads,
            sha,
            Math.min(Math.max(1_000, intervalMs), left),
          )),
        )
    }
    if (outOfTime) {
      problems.push({
        kind: 'timeout',
        text: `核对已到总时限 ${Math.round(timeoutMs / 1000)} 秒，未完成`,
      })
      break
    }
    if (problems.length === 0) {
      for (const [label, upload] of entries)
        write(`${label}（${upload.workerName}）：版本 ${upload.versionId} 占 100%`)
      if (domains.length)
        write(`域名 ${domains.join('、')} 归 ${(uploads.front ?? uploads.web).workerName}`)
      if (!checkHealthVersion)
        write(
          '::warning::发布的 web 版本没有 version_metadata 绑定（回滚到旧 tag）：没有比对健康接口的 Worker 版本，只核对了控制面；完整提交已由健康检查核对',
        )
      return 0
    }
    write(`第 ${attempt}/${attempts} 次核对未通过：${problems.map((item) => item.text).join('；')}`)
    if (attempt >= attempts) break
    if (timeLeft() <= intervalMs) {
      write(`核对已到总时限 ${Math.round(timeoutMs / 1000)} 秒，停止重试`)
      break
    }
    await sleep(intervalMs)
  }
  for (const item of problems) write(`::error::${item.text}`)
  const kinds = [...new Set(problems.map((item) => item.kind))]
  for (const kind of kinds) if (HINTS[kind]) write(`排查：${HINTS[kind]}`)
  if (kinds.includes('api')) write(`排查：${PERMISSION_HINT}`)
  return 1
}

/** 部署配置里是否声明了 version_metadata 绑定（决定是否比对健康接口的 Worker 版本）；配置不是合法 JSON 时报错。 */
export function declaresVersionMetadata(configText) {
  let config
  try {
    config = JSON.parse(configText)
  } catch {
    throw new ReleaseBlocked('web 部署配置（dist/server/wrangler.json）不是合法 JSON')
  }
  return Boolean(config?.version_metadata?.binding)
}

/**
 * 核对通过后报告主 Worker 实际在哪个机房执行、查库多久。只警告不失败：
 * cf-placement 官方说明将来可能取消（https://developers.cloudflare.com/workers/configuration/placement/ ，2026-12-24 核对），
 * 查库耗时也会受数据库休眠影响。
 * 只统计 HTTP 200、数据库可用且版本 ID 是 `versionId`（本次部署的主 Worker）的样本。返回要写进摘要的行。
 */
export async function reportRuntime({
  healthUrl,
  versionId,
  region,
  reference = placementReference(region),
  samples = 5,
  timeoutMs = 10_000,
  fetch: fetchImpl = globalThis.fetch,
}) {
  const colos = new Set()
  const latencies = []
  for (let index = 0; index < samples; index += 1) {
    try {
      const response = await fetchImpl(healthUrl, {
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'error',
        headers: { 'cache-control': 'no-cache' },
      })
      const body = await response.json()
      if (
        response.status !== 200 ||
        body?.db?.status !== 'up' ||
        body.workerVersionId !== versionId
      )
        continue
      const colo = /^(?:remote|local)-([A-Z]{3})$/.exec(
        response.headers.get('cf-placement') ?? '',
      )?.[1]
      if (colo) colos.add(colo)
      const latency = body.db.latencyMs
      if (Number.isFinite(latency)) latencies.push(latency)
    } catch {
      // 单次失败只少一个样本；不输出网络异常与响应正文
    }
  }
  latencies.sort((a, b) => a - b)
  const middle = latencies.length / 2
  const median = latencies.length
    ? (latencies[Math.ceil(middle) - 1] + latencies[Math.floor(middle)]) / 2
    : undefined
  const lines = [
    `主 Worker 运行位置：${region === 'off' ? '未设置' : regionText(region)}；实际机房：${[...colos].join('、') || '没有取到'}；查库中位数：${median === undefined ? '没有取到' : `${median} ms`}（${latencies.length} 次）`,
  ]
  if (region === 'off') return lines
  if (!colos.size)
    lines.push('::warning::公开响应没有 cf-placement 头，这次没能确认主 Worker 的实际机房')
  const unexpected = [...colos].filter((colo) => !reference?.colos.includes(colo))
  if (reference && unexpected.length)
    lines.push(
      `::warning::主 Worker 在 ${unexpected.join('、')} 执行，对照表实测是 ${reference.colos.join('、')}`,
    )
  // 健康接口的耗时含建立连接，放宽到对照表的两倍
  if (reference && median > reference.queryMs * 2)
    lines.push(
      `::warning::查库中位数 ${median} ms，明显高于对照表的 ${reference.queryMs} ms；数据库刚唤醒时属正常，持续偏高再重测运行位置`,
    )
  return lines
}

const USAGE =
  'Usage: node scripts/deploy/verify-activation.mjs --jobs <wrangler output file> --web <wrangler output file> [--front <wrangler output file>] [--limiter <wrangler output file>] --health <health URL> [--web-config <dist/server/wrangler.json>] [--sha <commit>] [--root <target checkout>]'

/**
 * 读命令行参数：同一参数出现两次直接报错（parseArgs 默认取最后一个，会悄悄换掉前面那份输出文件），
 * 几个输出文件指向同一份也报错。返回 { values } 或 { error }。
 */
export function parseCliArgs(args) {
  let parsed
  try {
    parsed = parseArgs({
      args,
      tokens: true,
      options: {
        jobs: { type: 'string' },
        web: { type: 'string' },
        front: { type: 'string' },
        limiter: { type: 'string' },
        health: { type: 'string' },
        'web-config': { type: 'string' },
        root: { type: 'string' },
        sha: { type: 'string' },
      },
    })
  } catch {
    // 解析异常会带原参数，不回显
    return { error: USAGE }
  }
  const { values, tokens } = parsed
  const seen = new Set()
  for (const token of tokens) {
    if (token.kind !== 'option') continue
    if (seen.has(token.name))
      return {
        error: `--${token.name} 出现了两次：每个参数只写一次，--jobs、--web、--front、--limiter 各给自己那次部署写出的输出文件`,
      }
    seen.add(token.name)
  }
  if (!values.jobs || !values.web || !values.health) return { error: USAGE }
  if (values.sha !== undefined && !/^[0-9a-f]{40}$/.test(values.sha))
    return { error: '--sha 要写完整的 40 位提交' }
  const outputs = [values.jobs, values.web, values.front, values.limiter]
    .filter(Boolean)
    .map((path) => resolve(path))
  if (new Set(outputs).size !== outputs.length)
    return {
      error:
        '--jobs、--web、--front、--limiter 指向同一份 wrangler 输出文件，每个 Worker 必须各读自己那一步的输出',
    }
  return { values }
}

/**
 * 由目标提交的内容决定核对范围。有 apps/web/wrangler.front.jsonc 就必须核对前置，
 * 缺输出文件、提交或构建产物时报错，不能因为参数写漏而少查；没有时为旧结构，忽略 --front。
 * 计数 Worker 同理：有 wrangler.limiter.jsonc 就必须给 --limiter。
 */
export async function verificationScope(values) {
  const app = join(values.root ?? '.', 'apps', 'web')
  const uploads = {
    jobs: parseUpload(await readFile(values.jobs, 'utf8'), 'jobs'),
    web: parseUpload(await readFile(values.web, 'utf8'), 'web'),
  }
  if (existsSync(join(app, 'wrangler.limiter.jsonc'))) {
    if (!values.limiter)
      throw new ReleaseBlocked(
        '这个提交有计数 Worker，必须给 --limiter <计数 Worker 部署的输出文件>',
      )
    uploads.limiter = parseUpload(await readFile(values.limiter, 'utf8'), '计数 Worker')
  }
  const mainPath = values['web-config'] ?? join(app, 'dist', 'server', 'wrangler.json')
  if (!existsSync(join(app, 'wrangler.front.jsonc'))) {
    // 旧用法不传 --web-config：只核对版本
    if (!values['web-config']) return { uploads, checkHealthVersion: true, sha: values.sha }
    const text = await readFile(mainPath, 'utf8')
    return {
      uploads,
      checkHealthVersion: declaresVersionMetadata(text),
      sha: values.sha,
      domains: customDomains(JSON.parse(text).routes),
    }
  }
  if (!values.front)
    throw new ReleaseBlocked('这个提交有前置 Worker，必须给 --front <前置部署的输出文件>')
  if (!values.sha) throw new ReleaseBlocked('这个提交有前置 Worker，必须给 --sha <本次完整提交>')
  uploads.front = parseUpload(await readFile(values.front, 'utf8'), '前置')
  const main = readJson(mainPath, '主 Worker 构建产物')
  const front = readJson(join(app, 'dist', 'front', 'wrangler.json'), '前置构建产物')
  return {
    uploads,
    checkHealthVersion: true,
    sha: values.sha,
    domains: customDomains(front.routes),
    placement: placementRegion(main.placement),
  }
}

if (isMain(import.meta.url)) {
  const { values, error } = parseCliArgs(process.argv.slice(2))
  if (error) {
    console.error(`::error::${error}`)
    process.exit(1)
  }
  try {
    const scope = await verificationScope(values)
    const api = createCloudflareApi({
      token: process.env.CLOUDFLARE_API_TOKEN,
      accountId: process.env.CLOUDFLARE_ACCOUNT_ID,
    })
    process.exitCode = await verifyActivation({ api, healthUrl: values.health, ...scope })
    if (process.exitCode === 0 && scope.placement) {
      const lines = await reportRuntime({
        healthUrl: values.health,
        versionId: scope.uploads.web.versionId,
        region: scope.placement,
      })
      for (const line of lines) console.error(line)
      const { env } = process
      if (env.GITHUB_STEP_SUMMARY)
        appendFileSync(
          env.GITHUB_STEP_SUMMARY,
          `${lines.map((line) => `- ${line.replace(/^::warning::/, '警告：')}`).join('\n')}\n`,
        )
    }
  } catch (error) {
    console.error(`::error::${errorText(error)}`)
    process.exitCode = 1
  }
}

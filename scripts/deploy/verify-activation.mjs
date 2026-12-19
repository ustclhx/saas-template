/**
 * 发布后核对线上跑的就是这次构建（web 与 jobs 两个 Worker，docs/ci.md §4）：
 * 1. 每个 Worker 的当前部署只有一个版本且占 100%（拦住灰度分流残留）；
 * 2. 该版本就是这次 `wrangler deploy` 上传的版本（版本 ID 取自 WRANGLER_OUTPUT_FILE_PATH 写出的输出文件）；
 * 3. web 健康接口返回的 Worker 版本 ID（version_metadata 绑定）与控制面一致（拦住域名指向别的 Worker）。
 *
 * 只读：控制面经 cloudflare-api.mjs 的 HTTP 客户端读当前部署，不调用 CLI，不写任何东西。
 * 边缘传播需要时间，整组检查有限次重试且有总时限；令牌被拒（401/403）不重试；全部失败时按问题类别给出排查提示。
 * 回滚到还没有 version_metadata 绑定的旧 tag 时不探测健康接口的版本字段（边缘上可能还是上一版带的 ID，会误报），
 * 只核对控制面；旧 tag 的完整提交仍由之前的健康检查（wait-healthy.mjs）核对。
 * 输出只含 Worker 名、版本 ID 与百分比，不含令牌、账号 ID 与响应正文。
 */
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { isMain } from '../lib/is-main.mjs'
import { CloudflareApiError, createCloudflareApi } from './cloudflare-api.mjs'

export const DEFAULT_ATTEMPTS = 6
export const DEFAULT_INTERVAL_MS = 10_000
/** 整段核对的总时限：重试、单次请求与等待都不超过它 */
export const DEFAULT_TIMEOUT_MS = 120_000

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
    if (entry?.type === 'deploy' && entry.version_id && entry.worker_name)
      found = { workerName: entry.worker_name, versionId: entry.version_id }
  }
  if (!found)
    throw new Error(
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
    const split = versions.map((item) => `${item.versionId} ${item.percentage}%`).join('，')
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
      text: `${label}（${upload.workerName}）当前版本 ${only.versionId} 不是这次上传的 ${upload.versionId}`,
    })
  return problems
}

/** 线上：web 健康接口回报的 Worker 版本 ID 须与这次上传一致。 */
async function checkHealth(fetchImpl, url, versionId, timeoutMs) {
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
  const reported = typeof body?.workerVersionId === 'string' ? body.workerVersionId : null
  if (reported === null)
    return [
      { kind: 'health', text: `web 健康接口没有返回 Worker 版本 ID（HTTP ${status ?? '无响应'}）` },
    ]
  if (reported !== versionId)
    return [
      {
        kind: 'health',
        text: `web 健康接口返回的 Worker 版本 ${reported} 与控制面 ${versionId} 不一致`,
      },
    ]
  return []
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
  health:
    '健康接口的 Worker 版本与控制面不一致：边缘传播通常一分钟内完成；持续不一致时检查自定义域名是否绑到了别的 Worker，以及 web 的 version_metadata 绑定（CF_VERSION_METADATA）是否在该环境声明。',
}

const PERMISSION_HINT =
  'Cloudflare API 读取失败：令牌需要 Workers Scripts Read（发布令牌已有的 Workers Scripts Write 也可）。'

/**
 * 整组检查最多 `attempts` 次、间隔 `intervalMs`，总时长不超过 `timeoutMs`；返回进程退出码。
 * `checkHealthVersion` 为 false 时（回滚到没有 version_metadata 绑定的旧版本）不探测健康接口，只核对控制面。
 * jobs 与 web 必须来自各自的上传输出：两者 Worker 名或版本 ID 相同即拒绝（多半是两步读了同一份输出文件）。
 */
export async function verifyActivation({
  api,
  uploads,
  healthUrl,
  checkHealthVersion = true,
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
      `::error::${entries.map(([label, upload]) => `${label}=${upload.workerName} ${upload.versionId}`).join('，')}：各 Worker 必须读自己那一步的上传输出（--jobs 与 --web 指向了同一份？）`,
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
  while (attempt < attempts && !outOfTime) {
    attempt += 1
    problems = []
    for (const [label, upload] of entries) {
      const left = timeLeft()
      if (left === 0) {
        outOfTime = true
        break
      }
      try {
        problems.push(...(await checkWorker(api, label, upload, left)))
      } catch (error) {
        // 令牌无效或缺权限，重试也不会好：直接失败
        if (error instanceof CloudflareApiError && (error.status === 401 || error.status === 403)) {
          write(`::error::${label}：${error.message}`)
          write(`排查：${PERMISSION_HINT}`)
          return 1
        }
        problems.push({ kind: 'api', text: `${label}：${error.message}` })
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
            uploads.web.versionId,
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
    throw new Error('web 部署配置（dist/server/wrangler.json）不是合法 JSON')
  }
  return Boolean(config?.version_metadata?.binding)
}

const USAGE =
  'Usage: node scripts/deploy/verify-activation.mjs --jobs <wrangler output file> --web <wrangler output file> --health <health URL> [--web-config <dist/server/wrangler.json>]'

/**
 * 读命令行参数：同一参数出现两次直接报错（parseArgs 默认取最后一个，会悄悄换掉前面那份输出文件），
 * --jobs 与 --web 指向同一份文件也报错。返回 { values } 或 { error }。
 */
export function parseCliArgs(args) {
  const { values, tokens } = parseArgs({
    args,
    tokens: true,
    options: {
      jobs: { type: 'string' },
      web: { type: 'string' },
      health: { type: 'string' },
      'web-config': { type: 'string' },
    },
  })
  const seen = new Set()
  for (const token of tokens) {
    if (token.kind !== 'option') continue
    if (seen.has(token.name))
      return {
        error: `--${token.name} 出现了两次：每个参数只写一次，--jobs 给 jobs 部署写出的输出文件，--web 给 web 部署写出的输出文件`,
      }
    seen.add(token.name)
  }
  if (!values.jobs || !values.web || !values.health) return { error: USAGE }
  if (resolve(values.jobs) === resolve(values.web))
    return {
      error: '--jobs 与 --web 指向同一份 wrangler 输出文件，两个 Worker 必须各读自己那一步的输出',
    }
  return { values }
}

if (isMain(import.meta.url)) {
  const { values, error } = parseCliArgs(process.argv.slice(2))
  if (error) {
    console.error(`::error::${error}`)
    process.exit(1)
  }
  try {
    const uploads = {
      jobs: parseUpload(await readFile(values.jobs, 'utf8'), 'jobs'),
      web: parseUpload(await readFile(values.web, 'utf8'), 'web'),
    }
    const checkHealthVersion = values['web-config']
      ? declaresVersionMetadata(await readFile(values['web-config'], 'utf8'))
      : true
    const api = createCloudflareApi({
      token: process.env.CLOUDFLARE_API_TOKEN,
      accountId: process.env.CLOUDFLARE_ACCOUNT_ID,
    })
    process.exitCode = await verifyActivation({
      api,
      uploads,
      healthUrl: values.health,
      checkHealthVersion,
    })
  } catch (error) {
    console.error(`::error::${error.message}`)
    process.exitCode = 1
  }
}

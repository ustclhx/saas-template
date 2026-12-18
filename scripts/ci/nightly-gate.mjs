#!/usr/bin/env node
// 模板发版闸门（docs/ci.md §6、§8）：
// 1. 所有版本：发版提交（或它在 main 上的祖先）最近一次「完整」的 Nightly，同一次运行里四项都成功。
//    只看 main 上已完成的运行，按创建时间从新到旧；接受同一运行里「重跑失败项」后的最新结果（jobs?filter=latest）。
//    有任何一项被跳过或缺失的运行（只跑部分 job 的手动触发、按频率全部跳过的定时运行）不算完整，跳过它继续往前找；
//    不同运行的结果不拼在一起。找到的第一次完整运行有失败、超时或被取消，闸门失败：先在那次运行上重跑失败项。
// 2. MINOR 及以上（版本号末位为 0）：发版提交上还要有 Mac 写回的 nightly-mac/e2e-full、nightly-mac/e2e-multi-tenant 都成功。
//    只认指定发布者（NIGHTLY_MAC_REPORTER，私有仓库写回用的 GitHub App 机器人账号，接口的 creator.login）、
//    链接指向私有仓库（NIGHTLY_MAC_REPO）运行的状态，同一 context 取其中最新一条；其他人写的同名状态不算。
//    没有设置 NIGHTLY_MAC_REPORTER（Mac 还没装好）时不要求这一项，只在输出里警告「本版未跑 Mac 整套」；设置后才强制。
// 用法：node scripts/ci/nightly-gate.mjs <发版提交> --version <x.y.z>
//（需要 gh 已登录或 GH_TOKEN，以及含 main 历史的本地仓库）。
import { execFileSync } from 'node:child_process'
import { isMain } from '../lib/is-main.mjs'

export const WORKFLOW_FILE = 'nightly.yml'
export const SUITES = ['e2e-full', 'e2e-multi-tenant', 'create-project-verify', 'pvuv-fjs-check']
// 大版本发版前由私有仓库的 Mac 再跑一次的套件
export const MAC_SUITES = ['e2e-full', 'e2e-multi-tenant']
export const MAC_STATUS_PREFIX = 'nightly-mac/'
const EVENTS = new Set(['schedule', 'workflow_dispatch', 'push'])
const FULL_SHA = /^[0-9a-f]{40}$/
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:[-+].*)?$/
const FAILED = new Set(['failure', 'cancelled', 'timed_out', 'startup_failure', 'action_required'])

/** MINOR 及以上（x.y.0）需要 Mac 那一次；版本号不合法时按需要处理 */
export function needsMac(version) {
  const match = VERSION.exec(version ?? '')
  return !match || match[3] === '0'
}

/** 可复用 workflow 的 job 在 API 里叫「调用方 / 被调用方」，调用方被跳过时只剩调用方名字 */
function suiteJobs(jobs, suite) {
  return jobs.filter((job) => job.name === suite || job.name?.startsWith(`${suite} / `))
}

// e2e-full 拆成多个 job（e2e-full.yml）：全量分片「(i/N)」、独立配置「(other configs)」、汇总「(results)」。
// 旧结构只有一个「e2e-full / e2e-full」，旧的完整 Nightly 照常认。
const PART = /^e2e-full \/ e2e-full \((.+)\)$/
const SHARD = /^(\d+)\/(\d+)$/
const E2E_FULL_FIXED_PARTS = ['other configs', 'results']

/** 拆分结构下缺了或没成功的部分（空数组表示齐全且全部成功）；不是拆分结构时返回 null */
function e2eFullProblems(own) {
  const parts = new Map()
  for (const job of own) {
    const part = PART.exec(job.name ?? '')?.[1]
    if (part) parts.set(part, job.conclusion)
  }
  if (!parts.size) return null
  const totals = new Set(
    [...parts.keys()].map((part) => SHARD.exec(part)?.[2]).filter((total) => total !== undefined),
  )
  const problems = []
  // 分片总数取自分片 job 名；一片都没有或各片总数不一致都算不齐
  if (totals.size !== 1) problems.push('全量分片')
  const total = totals.size === 1 ? Number([...totals][0]) : 0
  const expected = [
    ...Array.from({ length: total }, (_, i) => `${i + 1}/${total}`),
    ...E2E_FULL_FIXED_PARTS,
  ]
  for (const part of expected) {
    const conclusion = parts.get(part)
    if (conclusion !== 'success') problems.push(`${part}=${conclusion ?? '缺失'}`)
  }
  return problems
}

/**
 * 单个套件在一次运行里的结论：ok / failed / missing，detail 写明拆分结构下哪一部分不对。
 * 拆分后的 e2e-full 要求每一片、独立配置与汇总 job 都在且成功：缺片、跳片或只剩汇总成功都不放行。
 */
export function suiteVerdict(jobs, suite) {
  const own = suiteJobs(jobs, suite)
  if (suite === 'e2e-full') {
    const problems = e2eFullProblems(own)
    if (problems)
      return problems.length
        ? { verdict: 'failed', detail: problems.join('、') }
        : { verdict: 'ok' }
  }
  if (own.some((job) => FAILED.has(job.conclusion))) return { verdict: 'failed' }
  if (own.some((job) => job.conclusion === 'success')) return { verdict: 'ok' }
  return { verdict: 'missing' }
}

export const jobVerdict = (jobs, suite) => suiteVerdict(jobs, suite).verdict

const REPO_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const RUN_PATH = /^\/([^/]+)\/([^/]+)\/actions\/runs\/\d+(?:\/(?:job|attempts)\/\d+)?$/

/**
 * 状态链接必须是 https://github.com/<私有仓库>/actions/runs/<数字>（可带 /job/<数字> 或 /attempts/<数字>）。
 * 先按 URL 解析（../ 等会被规范化），再整段比对路径，不比前缀；查询串与锚点、用户名密码、端口都不接受。
 */
export function isMacRunUrl(url, repo) {
  if (typeof url !== 'string' || !REPO_NAME.test(repo ?? '')) return false
  let parsed
  try {
    parsed = new URL(url)
  } catch {
    return false
  }
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'github.com') return false
  if (parsed.port || parsed.username || parsed.password || parsed.search || parsed.hash)
    return false
  const match = RUN_PATH.exec(parsed.pathname)
  return Boolean(match) && `${match[1]}/${match[2]}`.toLowerCase() === repo.toLowerCase()
}

/**
 * 经核验的 Mac 状态：只取指定发布者、链接指向私有仓库运行的状态，同一 context 取最新一条。
 * @param {any[]} statuses
 * @param {{ reporter?: string, repo?: string } | undefined} mac
 * @returns {Map<string, string>} context → state
 */
export function trustedMacStatuses(statuses, mac) {
  const trusted = new Map()
  if (!mac?.reporter || !mac?.repo) return trusted
  for (const status of [...statuses].sort(
    (a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.id - a.id,
  )) {
    if (!status.context?.startsWith(MAC_STATUS_PREFIX) || trusted.has(status.context)) continue
    if (status.creator?.login !== mac.reporter) continue
    if (!isMacRunUrl(status.target_url, mac.repo)) continue
    trusted.set(status.context, status.state)
  }
  return trusted
}

/**
 * @param {{ sha: string, api: {
 *   runs: () => Promise<any[]>,
 *   runJobs: (runId: number) => Promise<any[]>,
 * }, isAncestor: (a: string, b: string) => boolean }} input
 * @returns {Promise<{ ok: boolean, reason: string, run?: string, skipped: string[] }>}
 */
export async function checkNightly({ sha, api, isAncestor }) {
  if (!FULL_SHA.test(sha ?? '')) return { ok: false, reason: '发版提交 SHA 无效', skipped: [] }
  const runs = (await api.runs())
    .filter(
      (run) =>
        run.status === 'completed' &&
        run.head_branch === 'main' &&
        EVENTS.has(run.event) &&
        FULL_SHA.test(run.head_sha ?? ''),
    )
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.id - a.id)
  const skipped = []
  for (const run of runs) {
    if (run.head_sha !== sha && !isAncestor(run.head_sha, sha)) continue
    const jobs = await api.runJobs(run.id)
    const verdicts = SUITES.map((suite) => ({ suite, ...suiteVerdict(jobs, suite) }))
    const missing = verdicts.filter((v) => v.verdict === 'missing')
    if (missing.length) {
      skipped.push(`${run.html_url}（缺 ${missing.map((v) => v.suite).join('、')}）`)
      continue
    }
    const failed = verdicts.filter((v) => v.verdict === 'failed')
    const where = `运行 ${run.id}（提交 ${run.head_sha.slice(0, 12)}）`
    if (failed.length)
      return {
        ok: false,
        reason: `${where} 是最近一次完整的 Nightly，未通过：${failed.map((v) => (v.detail ? `${v.suite}（${v.detail}）` : v.suite)).join('、')}。在该运行上重跑失败项（gh run rerun ${run.id} --failed），全绿后再发版`,
        run: run.html_url,
        skipped,
      }
    return { ok: true, reason: `${where} 四项全部通过`, run: run.html_url, skipped }
  }
  return {
    ok: false,
    reason:
      '发版提交及其祖先上没有完整的 Nightly：手动触发一次 jobs=all（gh workflow run nightly.yml），全绿后再发版',
    skipped,
  }
}

/**
 * MINOR 及以上：发版提交上两套 e2e 的 Mac 结果都成功。
 * @param {{ sha: string, statuses: any[], mac?: { reporter?: string, repo?: string } }} input
 * @returns {{ ok: boolean, reason: string }}
 */
export function checkMac({ sha, statuses, mac }) {
  // Mac 还没装好（没登记可信发布者）时不卡发版，只警告；登记之后才强制
  if (!mac?.reporter)
    return {
      ok: true,
      warning: true,
      reason:
        '警告：本版未跑 Mac 整套（公开仓库没有设置 NIGHTLY_MAC_REPORTER，Mac 还没装好；装好后大版本会强制要求，docs/ci.md §6）',
    }
  if (!mac.repo)
    return {
      ok: false,
      reason: '已设置 NIGHTLY_MAC_REPORTER 但没有设置 NIGHTLY_MAC_REPO，无法核验 Mac 结果的来源',
    }
  const trusted = trustedMacStatuses(statuses, mac)
  const state = (suite) => trusted.get(`${MAC_STATUS_PREFIX}${suite}`)
  const bad = MAC_SUITES.filter((suite) => state(suite) !== 'success')
  if (bad.length)
    return {
      ok: false,
      reason: `发版提交 ${sha.slice(0, 12)} 上 ${bad.map((suite) => `${MAC_STATUS_PREFIX}${suite}=${state(suite) ?? '无'}`).join('、')}（只认 ${mac.reporter} 写的状态）。在私有仓库手动触发：gh workflow run nightly-mac.yml --repo ${mac.repo} -f sha=${sha}，全绿后再发版`,
    }
  return {
    ok: true,
    reason: `发版提交 ${sha.slice(0, 12)} 上 Mac 两套 e2e 通过（${mac.reporter}）`,
  }
}

/**
 * @param {{ sha: string, version: string, api: Parameters<typeof checkNightly>[0]['api'] & {
 *   statuses: (sha: string) => Promise<any[]> }, isAncestor: (a: string, b: string) => boolean,
 *   mac?: { reporter?: string, repo?: string } }} input
 */
export async function checkRelease({ sha, version, api, isAncestor, mac }) {
  const nightly = await checkNightly({ sha, api, isAncestor })
  if (!needsMac(version)) return { ...nightly, mac: undefined }
  // 没登记发布者时 checkMac 不看状态，只警告；这时不查接口，接口出错也不能卡发版
  const macResult = checkMac({ sha, statuses: mac?.reporter ? await api.statuses(sha) : [], mac })
  return { ...nightly, ok: nightly.ok && macResult.ok, mac: macResult }
}

const sh = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 << 20 }).trim()

export function ghApi(repo) {
  const get = (path) =>
    JSON.parse(sh('gh', ['api', '-H', 'Accept: application/vnd.github+json', path]))
  return {
    runs: async () =>
      get(
        `repos/${repo}/actions/workflows/${WORKFLOW_FILE}/runs?branch=main&status=completed&per_page=50`,
      ).workflow_runs,
    runJobs: async (id) =>
      get(`repos/${repo}/actions/runs/${id}/jobs?filter=latest&per_page=100`).jobs,
    statuses: async (sha) => get(`repos/${repo}/commits/${sha}/statuses?per_page=100`),
  }
}

function isAncestor(a, b) {
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', a, b], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

async function main(argv, env) {
  const repo =
    env.GITHUB_REPOSITORY ||
    sh('gh', ['repo', 'view', '--json', 'nameWithOwner', '-q', '.nameWithOwner'])
  const versionAt = argv.indexOf('--version')
  const version = versionAt === -1 ? undefined : argv[versionAt + 1]
  if (!version)
    throw new Error('用法：node scripts/ci/nightly-gate.mjs <发版提交> --version <x.y.z>')
  const rev = argv.find((arg, i) => !arg.startsWith('--') && i !== versionAt + 1) ?? 'HEAD'
  const sha = sh('git', ['rev-parse', `${rev}^{commit}`])
  // 仓库变量（docs/runbooks/self-hosted-runner.md §2）；Actions 里由 workflow 传入，本地读不到时用 gh 查
  const variable = (name) => {
    if (env[name] !== undefined) return env[name]
    try {
      return execFileSync('gh', ['variable', 'get', name, '--repo', repo], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim()
    } catch {
      return ''
    }
  }
  const mac = needsMac(version)
    ? { reporter: variable('NIGHTLY_MAC_REPORTER'), repo: variable('NIGHTLY_MAC_REPO') }
    : undefined
  const result = await checkRelease({ sha, version, api: ghApi(repo), isAncestor, mac })
  for (const line of result.skipped) console.log(`不完整，跳过：${line}`)
  console.log(`Nightly：${result.reason}${result.run ? `（${result.run}）` : ''}`)
  const macLine = result.mac
    ? `Mac（${version} 是大版本）：${result.mac.reason}`
    : `Mac：${version} 是补丁版本，不需要`
  console.log(macLine)
  // 在 Actions 里同时标成警告注释，发版运行的摘要页能直接看到
  if (result.mac?.warning && env.GITHUB_ACTIONS) console.log(`::warning::${result.mac.reason}`)
  console.log(result.ok ? '发版闸门通过' : '发版闸门未通过')
  if (!result.ok) process.exitCode = 1
}

if (isMain(import.meta.url)) {
  await main(process.argv.slice(2), process.env)
}

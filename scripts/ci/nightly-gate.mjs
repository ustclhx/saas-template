#!/usr/bin/env node
// 模板发版闸门：发版提交（或它在 main 上的祖先）最近一次「完整」的 Nightly 四项任务必须全部成功（docs/ci.md §6、§7）。
// - 只看 main 上已完成的 Nightly 运行，按创建时间从新到旧；接受同一运行里「重跑失败项」后的最新结果（jobs?filter=latest）。
// - 某项被跳过或缺失的运行（只跑部分 job 的手动触发、按频率全部跳过的定时运行）不算完整，跳过它继续往前找。
// - 两套 e2e 在定时运行里交给私有仓库的 Mac 时（NIGHTLY_E2E_ON_MAC，§8），以该提交上的
//   提交状态 nightly-mac/<套件> 代替；状态未出现时这次运行同样不完整。
// - 找到的第一次完整运行有任何一项失败、超时或被取消，闸门失败：先在那次运行上重跑失败项。
// 用法：node scripts/ci/nightly-gate.mjs <发版提交>（需要 gh 已登录或 GH_TOKEN，以及含 main 历史的本地仓库）。
import { execFileSync } from 'node:child_process'
import { isMain } from '../lib/is-main.mjs'

export const WORKFLOW_FILE = 'nightly.yml'
export const SUITES = ['e2e-full', 'e2e-multi-tenant', 'create-project-verify', 'pvuv-fjs-check']
// 可由私有仓库 Mac 提交状态代替的套件
export const MAC_SUITES = ['e2e-full', 'e2e-multi-tenant']
export const MAC_STATUS_PREFIX = 'nightly-mac/'
const EVENTS = new Set(['schedule', 'workflow_dispatch', 'push'])
const FULL_SHA = /^[0-9a-f]{40}$/
const FAILED = new Set(['failure', 'cancelled', 'timed_out', 'startup_failure', 'action_required'])

/** 可复用 workflow 的 job 在 API 里叫「调用方 / 被调用方」，调用方被跳过时只剩调用方名字 */
function suiteJobs(jobs, suite) {
  return jobs.filter((job) => job.name === suite || job.name?.startsWith(`${suite} / `))
}

/**
 * 单个套件在一次运行里的结论：ok / failed / missing
 * @param {any[]} jobs
 * @param {string} suite
 * @param {Map<string, string>} statuses context → 最新状态
 */
export function suiteVerdict(jobs, suite, statuses) {
  const own = suiteJobs(jobs, suite)
  if (own.some((job) => FAILED.has(job.conclusion))) return { verdict: 'failed', via: 'job' }
  if (own.some((job) => job.conclusion === 'success')) return { verdict: 'ok', via: 'job' }
  if (MAC_SUITES.includes(suite)) {
    const state = statuses.get(`${MAC_STATUS_PREFIX}${suite}`)
    if (state === 'success') return { verdict: 'ok', via: 'mac' }
    if (state === 'failure' || state === 'error') return { verdict: 'failed', via: 'mac' }
  }
  return { verdict: 'missing', via: own.length ? 'skipped' : 'absent' }
}

/**
 * @param {{ sha: string, api: {
 *   runs: () => Promise<any[]>,
 *   runJobs: (runId: number) => Promise<any[]>,
 *   statuses: (sha: string) => Promise<any[]>,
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
    const statuses = new Map()
    // 接口按时间从新到旧返回，同一 context 只取最新一条
    for (const status of await api.statuses(run.head_sha))
      if (!statuses.has(status.context)) statuses.set(status.context, status.state)
    const verdicts = SUITES.map((suite) => ({ suite, ...suiteVerdict(jobs, suite, statuses) }))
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
        reason: `${where} 是最近一次完整的 Nightly，未通过：${failed.map((v) => `${v.suite}${v.via === 'mac' ? '（Mac）' : ''}`).join('、')}。在该运行上重跑失败项（gh run rerun ${run.id} --failed；Mac 的套件在私有仓库重跑），全绿后再发版`,
        run: run.html_url,
        skipped,
      }
    return {
      ok: true,
      reason: `${where} 四项全部通过${verdicts.some((v) => v.via === 'mac') ? '（e2e 由 Mac 跑）' : ''}`,
      run: run.html_url,
      skipped,
    }
  }
  return {
    ok: false,
    reason:
      '发版提交及其祖先上没有完整的 Nightly：手动触发一次 jobs=all（gh workflow run nightly.yml），全绿后再发版',
    skipped,
  }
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
  const sha = sh('git', ['rev-parse', `${argv[0] ?? 'HEAD'}^{commit}`])
  const result = await checkNightly({ sha, api: ghApi(repo), isAncestor })
  for (const line of result.skipped) console.log(`不完整，跳过：${line}`)
  console.log(
    `${result.ok ? 'Nightly 闸门通过' : 'Nightly 闸门未通过'}：${result.reason}${result.run ? `（${result.run}）` : ''}`,
  )
  if (!result.ok) process.exitCode = 1
}

if (isMain(import.meta.url)) {
  await main(process.argv.slice(2), process.env)
}

import { execFile } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { promisify } from 'node:util'
import { isMain } from '../lib/is-main.mjs'

const execFileAsync = promisify(execFile)
const fullSha = /^[0-9a-f]{40}$/
const escapeCommand = (value) =>
  value.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A')
const escapeHtml = (value) =>
  value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

export function jobSummary(value) {
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${value}\n`)
}

export function policyEnv(env = process.env) {
  return {
    phase: env.RELEASE_PHASE || 'live',
    event: env.GITHUB_EVENT_NAME,
    bypass: env.RELEASE_BYPASS || 'none',
    reason: env.RELEASE_REASON || '',
    actor: env.GITHUB_ACTOR || 'unknown',
  }
}

/**
 * 按 `filter`（如 head_sha）读某个 workflow 的运行记录，逐页读完。
 * 不用 status=success 筛选——GitHub 的这个筛选会滞后，运行成功一个多小时后仍可能查不到；
 * 是否成功由调用方按 status=completed 且 conclusion=success 显式判断（runSucceeded）。
 */
export async function workflowRunsViaGh(workflow, filter, exec = execFileAsync) {
  const repo = process.env.GITHUB_REPOSITORY
  if (!repo) throw new Error('GITHUB_REPOSITORY is required')
  const query = new URLSearchParams({ ...filter, per_page: '100' })
  const { stdout } = await exec('gh', [
    'api',
    '--paginate',
    `repos/${repo}/actions/workflows/${workflow}/runs?${query}`,
    '--jq',
    '.workflow_runs[] | {id, head_sha, head_branch, event, status, conclusion, display_title}',
  ])
  // --paginate 配 --jq 时每条记录一行（跨页连续输出）
  return stdout
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line))
}

/** 运行已结束且成功；进行中（status 不是 completed）或其他结论都不算 */
export function runSucceeded(run) {
  return run.status === 'completed' && run.conclusion === 'success'
}

export function ciRunsViaGh(sha, exec = execFileAsync) {
  return workflowRunsViaGh('ci.yml', { head_sha: sha, branch: 'main', event: 'push' }, exec)
}

export async function isOnMainViaGit(sha) {
  try {
    await execFileAsync('git', ['merge-base', '--is-ancestor', sha, 'origin/main'])
    return true
  } catch {
    return false
  }
}

export async function checkCi(
  sha,
  {
    phase = 'live',
    event,
    bypass = 'none',
    reason = '',
    actor = 'unknown',
    ciRuns = ciRunsViaGh,
    write = console.error,
    summary = jobSummary,
  } = {},
) {
  if (!fullSha.test(sha ?? '') || !['testing', 'live'].includes(phase)) {
    write('release check: full commit SHA and RELEASE_PHASE=testing|live are required')
    return 1
  }
  if (
    !['none', 'hotfix'].includes(bypass) ||
    (bypass === 'hotfix' && (event !== 'workflow_dispatch' || !reason.trim()))
  ) {
    write('release check: hotfix bypass requires workflow_dispatch and a nonempty reason')
    return 1
  }
  if (phase === 'testing' || bypass === 'hotfix') {
    const record = {
      type: phase === 'testing' ? 'testing' : 'hotfix',
      reason: phase === 'testing' ? reason.trim() || 'RELEASE_PHASE=testing' : reason.trim(),
      actor,
      sha,
    }
    write(
      `::warning::CI bypass ${escapeCommand(`type=${record.type} reason=${record.reason} actor=${record.actor} sha=${sha}`)}`,
    )
    summary(`CI bypass\n<pre>${escapeHtml(JSON.stringify(record, null, 2))}</pre>`)
    return 0
  }
  const runs = await ciRuns(sha)
  if (
    !runs.some(
      (run) =>
        run.head_sha === sha &&
        run.head_branch === 'main' &&
        run.event === 'push' &&
        runSucceeded(run),
    )
  ) {
    write(`release check: ${sha} has no successful CI push run on main`)
    return 1
  }
  write(`release check: ${sha} passed CI on main`)
  return 0
}

/** 生产发布的 Sentry 门禁读取的 GitHub production environment secrets；生成器的清单复用同一份 */
export const SENTRY_RELEASE_SECRETS = [
  'SENTRY_DSN',
  'SENTRY_AUTH_TOKEN',
  'SENTRY_ORG',
  'SENTRY_PROJECT',
]

export function checkSentry(
  env = process.env,
  { write = console.error, summary = jobSummary } = {},
) {
  const phase = env.RELEASE_PHASE || 'live'
  if (!['testing', 'live'].includes(phase)) {
    write('release check: RELEASE_PHASE must be testing or live')
    return 1
  }
  const missing = SENTRY_RELEASE_SECRETS.filter((name) => !env[name]?.trim())
  if (!missing.length) return 0
  const message = `Production Sentry configuration missing: ${missing.join(', ')}`
  write(`::${phase === 'testing' ? 'warning' : 'error'}::${message}`)
  summary(`Sentry ${phase === 'testing' ? 'warning' : 'error'}: ${message}`)
  return phase === 'testing' ? 0 : 1
}

if (isMain(import.meta.url)) {
  // 子命令写死在工作流里，目标值只作它的参数，不会被当成子命令
  const [command, sha] = process.argv.slice(2)
  if (command === 'sentry') {
    process.exitCode = checkSentry()
  } else if (command !== 'ci' || !fullSha.test(sha ?? '') || !(await isOnMainViaGit(sha))) {
    // 升级前的预发流程不带子命令：重跑那些旧运行会停在这里，改从 main 手动发布（docs/ci.md §9）
    console.error('release check: expected `ci` and a full commit SHA on main')
    process.exitCode = 1
  } else {
    process.exitCode = await checkCi(sha, policyEnv())
  }
}

import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { isMain } from '../lib/is-main.mjs'
import {
  checkCi,
  ciRunsViaGh,
  isOnMainViaGit,
  policyEnv,
  runSucceeded,
  workflowRunsViaGh,
} from './release-policy.mjs'
import { stagingPresence } from './staging-presence.mjs'

const WORKFLOW = '.github/workflows/deploy-production.yml'
const repoRoot = fileURLToPath(new URL('../../', import.meta.url))

/** 目标提交里的发布流程与当前检出（main）的是否逐字相同；读不到算不同。 */
export async function sameWorkflowViaGit(sha) {
  try {
    const { stdout } = await promisify(execFile)('git', ['show', `${sha}:${WORKFLOW}`], {
      cwd: repoRoot,
      encoding: 'buffer',
    })
    return stdout.equals(readFileSync(join(repoRoot, WORKFLOW)))
  } catch {
    return false
  }
}

const STAGING_TARGET = 'Deploy staging target '

/**
 * 这次预发运行实际部署的是不是 `sha`。运行记录的 head_sha 只是触发时 main 的最新提交，实际目标写在标题里
 * （deploy-staging.yml 的 run-name），所以有目标标题的只认标题。
 * 没有目标标题的只会是升级前的旧记录，仍按 head_sha 认，否则升级后没法退回旧版本：workflow_run 用的是默认分支最新提交里的
 * 流程文件，手动运行只接受 main，main 上的流程带着标题时，新记录一定带标题
 * （https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows ，2026-12-28 核对）。
 * 重跑旧运行会沿用旧流程，它停在 release-policy.mjs，不会多出没有标题的成功记录。
 */
const deployedTarget = (run, sha) =>
  run.display_title?.startsWith(STAGING_TARGET)
    ? run.display_title === `${STAGING_TARGET}${sha}` && run.head_branch === 'main'
    : run.head_sha === sha

/**
 * 生产发布前置校验（production-deployment spec）：被发布的提交必须在 main 历史上，
 * 且该完整 SHA 有成功的 main push CI 运行；仓库带预发（stagingPresence：预发工作流与两份 env.staging 齐全）时还要求同一 SHA
 * 有成功的 staging 发布。新生成的衍生项目不带预发（openspec drop-derived-staging D1）。
 * 推送 v* 标签时，GitHub 运行的是标签所指提交里的发布流程，旧流程可能跳过后来加的检查；旧流程也从 main 的检出运行本脚本，
 * 所以在这里拦：流程与 main 不同就停，改由 main 的手动入口发布。放在所有绕过之前。模板发版的 template-v* 标签不部署，不适用。
 * CI 仅允许共享策略声明的绕过。只输出结论，不输出 API 响应正文。
 */
export async function checkRelease(
  sha,
  {
    isOnMain,
    hasStaging = true,
    stagingRuns,
    ref = '',
    sameWorkflow = sameWorkflowViaGit,
    write = console.error,
    ...policy
  },
) {
  if (!/^[0-9a-f]{40}$/.test(sha ?? '')) {
    write('release check: expected a full 40-character commit SHA')
    return 1
  }
  if (!(await isOnMain(sha))) {
    write(`release check: ${sha} is not on main`)
    return 1
  }
  if (policy.event === 'push' && ref.startsWith('refs/tags/v') && !(await sameWorkflow(sha))) {
    write(
      '::error::这个提交带的是旧的发布流程，不能靠推送标签发布。请在 GitHub Actions 里选 main 分支，手动运行 Deploy production，并填上这个标签。数据库和线上版本都还没有改动。',
    )
    return 1
  }
  if (!hasStaging) {
    write(`release check: ${sha} is on main; this repository has no staging deployment`)
    return checkCi(sha, { ...policy, write })
  }
  const runs = await stagingRuns(sha)
  const ok = runs.some((run) => deployedTarget(run, sha) && runSucceeded(run))
  if (!ok) {
    write(
      `release check: ${sha} has no successful Deploy staging run; deploy it from main first: gh workflow run deploy-staging.yml --ref main -f sha=${sha}`,
    )
    return 1
  }
  write(`release check: ${sha} is on main and was deployed to staging`)
  return checkCi(sha, { ...policy, write })
}

/** 自动预发在提交合并、CI 通过后触发，按这么久找；更晚才补跑 CI 的，从 main 手动发布一次预发即可 */
const AUTO_DEPLOY_WINDOW_MS = 7 * 24 * 60 * 60_000

const committedAtViaGit = async (sha) =>
  (
    await promisify(execFile)('git', ['show', '-s', '--format=%cI', sha], { cwd: repoRoot })
  ).stdout.trim()

/**
 * 可能部署过 `sha` 的预发运行记录。挂在它自己名下的（含升级前的旧记录）按 head_sha 查；记录挂在别的提交上的按时间查，
 * 由标题认目标：自动发布只看合并后的一段时间，手动重发很少，从合并时查到现在。
 * 翻页有上界：带这些条件的查询，GitHub 最多返回 1000 条，即 10 页
 * （https://docs.github.com/en/rest/actions/workflow-runs ，2026-12-28 核对）；超出的当作没有，不会误放行。
 * 线上已经更新时自动发布会跳过 deploy、整次运行仍算成功（deploy-staging.yml 的 order），所以成功的还要确认 deploy 真的跑成了。
 */
export async function stagingRunsViaGh(
  sha,
  { exec = promisify(execFile), committedAt = committedAtViaGit } = {},
) {
  const since = Date.parse(await committedAt(sha))
  if (Number.isNaN(since)) throw new Error('release check: cannot read the commit time')
  const time = (value) => new Date(value).toISOString().replace('.000Z', 'Z')
  const query = (extra) => workflowRunsViaGh('deploy-staging.yml', extra, exec)
  const runs = [
    await query({ head_sha: sha }),
    await query({
      branch: 'main',
      event: 'workflow_run',
      created: `${time(since)}..${time(since + AUTO_DEPLOY_WINDOW_MS)}`,
    }),
    await query({ branch: 'main', event: 'workflow_dispatch', created: `>=${time(since)}` }),
  ]
  const deployed = async (run) => {
    if (!deployedTarget(run, sha) || !runSucceeded(run)) return true
    const path = `repos/${process.env.GITHUB_REPOSITORY}/actions/runs/${run.id}/jobs?filter=all&per_page=100`
    const jq = '.jobs[] | select(.name == "deploy") | .conclusion'
    const { stdout } = await exec('gh', ['api', '--paginate', path, '--jq', jq])
    return stdout.split('\n').includes('success')
  }
  const all = runs.flat()
  const kept = await Promise.all(all.map(deployed))
  return all.filter((_, index) => kept[index])
}

if (isMain(import.meta.url)) {
  // 门禁从 main 的检出运行，以 main 上的预发配置为准；配置不完整时抛错，发布停下
  process.exitCode = await checkRelease(process.argv[2], {
    isOnMain: isOnMainViaGit,
    hasStaging: stagingPresence(),
    stagingRuns: (sha) => stagingRunsViaGh(sha),
    ciRuns: ciRunsViaGh,
    // biome-ignore lint/suspicious/noUndeclaredEnvVars: 发布入口直接执行，不经过 Turbo 缓存。
    ref: process.env.GITHUB_REF,
    ...policyEnv(),
  })
}

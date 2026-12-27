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
 * 预发手动重新发布旧提交时，运行记录的 head_sha 仍是 main 当前提交，实际部署的写在标题里（deploy-staging.yml 的 run-name）。
 * 标题写着别的提交的不算这个提交的预发成功。
 */
const deployedTarget = (run, sha) =>
  !run.display_title?.startsWith(STAGING_TARGET) || run.display_title === `${STAGING_TARGET}${sha}`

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
  const ok = runs.some(
    (run) => run.head_sha === sha && deployedTarget(run, sha) && runSucceeded(run),
  )
  if (!ok) {
    write(`release check: ${sha} has no successful Deploy staging run`)
    return 1
  }
  write(`release check: ${sha} is on main and was deployed to staging`)
  return checkCi(sha, { ...policy, write })
}

export function stagingRunsViaGh(sha, exec) {
  return workflowRunsViaGh('deploy-staging.yml', sha, {}, exec)
}

if (isMain(import.meta.url)) {
  // 门禁从 main 的检出运行，以 main 上的预发配置为准；配置不完整时抛错，发布停下
  process.exitCode = await checkRelease(process.argv[2], {
    isOnMain: isOnMainViaGit,
    hasStaging: stagingPresence(),
    stagingRuns: stagingRunsViaGh,
    ciRuns: ciRunsViaGh,
    // biome-ignore lint/suspicious/noUndeclaredEnvVars: 发布入口直接执行，不经过 Turbo 缓存。
    ref: process.env.GITHUB_REF,
    ...policyEnv(),
  })
}

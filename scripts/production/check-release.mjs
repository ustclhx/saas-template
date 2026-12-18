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

/**
 * 生产发布前置校验（production-deployment spec）：被发布的提交必须在 main 历史上，
 * 且该完整 SHA 有成功的 main push CI 运行；仓库带预发（stagingPresence：预发工作流与两份 env.staging 齐全）时还要求同一 SHA
 * 有成功的 staging 发布。新生成的衍生项目不带预发（openspec drop-derived-staging D1）。
 * CI 仅允许共享策略声明的绕过。只输出结论，不输出 API 响应正文。
 */
export async function checkRelease(
  sha,
  { isOnMain, hasStaging = true, stagingRuns, write = console.error, ...policy },
) {
  if (!/^[0-9a-f]{40}$/.test(sha ?? '')) {
    write('release check: expected a full 40-character commit SHA')
    return 1
  }
  if (!(await isOnMain(sha))) {
    write(`release check: ${sha} is not on main`)
    return 1
  }
  if (!hasStaging) {
    write(`release check: ${sha} is on main; this repository has no staging deployment`)
    return checkCi(sha, { ...policy, write })
  }
  const runs = await stagingRuns(sha)
  const ok = runs.some((run) => run.head_sha === sha && runSucceeded(run))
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
    ...policyEnv(),
  })
}

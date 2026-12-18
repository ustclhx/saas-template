import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseJsonc } from './check-wrangler-envs.mjs'

const repoRoot = fileURLToPath(new URL('../../', import.meta.url))
const WORKFLOW = '.github/workflows/deploy-staging.yml'
const CONFIGS = ['apps/web/wrangler.jsonc', 'apps/jobs/wrangler.jsonc']

/**
 * 仓库是否带预发（openspec drop-derived-staging D1）。发布门禁与 CI 检查只用这一个判断：
 * 预发工作流与 web / jobs 两份 env.staging 要么都在，要么都不在；只删了其中一部分（半残）直接报错，
 * 避免门禁按「没有预发」静默放行，或预发流水线部署一个缺配置的环境。
 */
export function stagingPresence(root = repoRoot) {
  const parts = {
    [WORKFLOW]: existsSync(join(root, WORKFLOW)),
    ...Object.fromEntries(
      CONFIGS.map((path) => [
        `${path} env.staging`,
        Boolean(parseJsonc(readFileSync(join(root, path), 'utf8')).env?.staging),
      ]),
    ),
  }
  const present = Object.values(parts)
  if (present.every(Boolean)) return true
  if (!present.some(Boolean)) return false
  const describe = (want) =>
    Object.entries(parts)
      .filter(([, value]) => value === want)
      .map(([name]) => name)
      .join('、')
  throw new Error(
    `预发配置不完整：有 ${describe(true)}，缺 ${describe(false)}。带预发的仓库三者都要有；不带预发的仓库三者都删掉（见 openspec drop-derived-staging）`,
  )
}

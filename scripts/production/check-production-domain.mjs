import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isMain } from '../lib/is-main.mjs'
import { parseJsonc } from './check-wrangler-envs.mjs'

/**
 * 生产发布前核对生产域名：新项目由生成器把 web 生产自定义域名与发布流水线的 PRODUCTION_URL 设成占位值
 * （configure-production-domain.invalid / configure-production-url.invalid），忘了改时首发会在挂自定义域名这一步失败，
 * 而此时数据库迁移已经跑完。生产发布流水线第一步运行本检查，占位或彼此不一致就在迁移前失败。
 * 模板仓库的 pnpm check 不跑它：生成项目的生产段要保留占位，等上线前由项目自己填写。
 */
const PLACEHOLDER = /(^|\.)(invalid|example|test|localhost)$/

function hostOf(value) {
  try {
    return new URL(value).hostname
  } catch {
    return ''
  }
}

/** @returns {string[]} 问题列表，空表示通过 */
export function checkProductionDomain({ wrangler, productionUrl }) {
  const problems = []
  const production = wrangler?.env?.production ?? {}
  const appHost = hostOf(production.vars?.APP_URL ?? '')
  const patterns = (production.routes ?? []).map((route) => route?.pattern ?? '')
  if (!appHost) problems.push('apps/web/wrangler.jsonc 生产段的 APP_URL 不是有效的 https 地址')
  else if (PLACEHOLDER.test(appHost))
    problems.push(`apps/web/wrangler.jsonc 生产段的 APP_URL 主机 ${appHost} 是占位值，改成生产域名`)
  if (patterns.length === 0)
    problems.push('apps/web/wrangler.jsonc 生产段没有 routes：按 APP_URL 的主机名加自定义域名')
  for (const pattern of patterns) {
    if (PLACEHOLDER.test(pattern))
      problems.push(`apps/web/wrangler.jsonc 生产自定义域名 ${pattern} 是占位值，改成生产域名`)
    else if (appHost && pattern !== appHost)
      problems.push(
        `apps/web/wrangler.jsonc 生产自定义域名 ${pattern} 与 APP_URL 的主机 ${appHost} 不一致`,
      )
  }
  const urlHost = hostOf(productionUrl ?? '')
  if (!urlHost)
    problems.push(
      '发布流水线的 PRODUCTION_URL 不是有效地址（.github/workflows/deploy-production.yml）',
    )
  else if (PLACEHOLDER.test(urlHost))
    problems.push(
      `发布流水线的 PRODUCTION_URL 主机 ${urlHost} 是占位值，改成 https://<生产域名>（.github/workflows/deploy-production.yml）`,
    )
  else if (appHost && urlHost !== appHost)
    problems.push(`发布流水线的 PRODUCTION_URL 主机 ${urlHost} 与 APP_URL 的主机 ${appHost} 不一致`)
  return problems
}

if (isMain(import.meta.url)) {
  const rootIndex = process.argv.indexOf('--root')
  const root = rootIndex > 0 ? (process.argv[rootIndex + 1] ?? '.') : '.'
  const wrangler = parseJsonc(readFileSync(join(root, 'apps/web/wrangler.jsonc'), 'utf8'))
  const problems = checkProductionDomain({ wrangler, productionUrl: process.env.PRODUCTION_URL })
  for (const problem of problems) console.error(problem)
  if (problems.length) {
    console.error('生产域名未配置好，已在迁移和部署之前停止。改好后重新发布。')
    process.exit(1)
  }
  console.log(`生产域名检查通过：${hostOf(process.env.PRODUCTION_URL ?? '')}`)
}

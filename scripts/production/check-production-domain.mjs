import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  domainProblems,
  effectiveRoutes,
  MAIN_CONFIG,
  normalizeHost,
  PLACEHOLDER_HOST,
  readFront,
} from '../deploy/release-target.mjs'
import { isMain } from '../lib/is-main.mjs'
import { parseJsonc } from './check-wrangler-envs.mjs'

/**
 * 生产发布前核对生产域名：新项目由生成器把前置生产自定义域名与发布流水线的 PRODUCTION_URL 设成占位值
 * （configure-production-domain.invalid / configure-production-url.invalid），忘了改时首发会在挂自定义域名这一步失败，
 * 而此时数据库迁移已经跑完。生产发布流水线第一步运行本检查，不合格就在迁移前失败。
 * 模板仓库的 pnpm check 不跑它：生成项目的生产段要保留占位，等上线前由项目自己填写。
 *
 * 规则：生产 APP_URL 与 PRODUCTION_URL 都必须逐字写成 https://<小写主机名>（不带末尾斜杠、端口、路径、问号、井号、
 * 末尾点），两者相同，这个主机就是主域。发布前校验、部署后的健康检查（拼 /api/health）和站点隔离检查用的是同一个写法，
 * 写法不同会在部署后才失败。路由由 release-target.mjs 的 domainProblems 判断，与发布脚本同一套：每条都是自有域名，
 * 写成小写、不带末尾点，可以有多个，主域必须在内，占位值拒绝。
 * routes 在前置配置里；没有前置配置的旧提交（回退时会检出）读 web 自己的，含从顶层继承的。
 */
const WORKFLOW = '.github/workflows/deploy-production.yml'

/** 必须逐字是 https://<小写主机名>；不合格返回 { error }（含应写成的样子） */
export function siteRoot(value) {
  const raw = String(value ?? '')
  let url
  try {
    url = new URL(raw)
  } catch {
    return { error: '不是有效地址，写成 https://<生产主域>' }
  }
  const host = normalizeHost(url.hostname)
  const expected = host ? `https://${host}` : 'https://<生产主域>'
  if (url.protocol !== 'https:' || url.username || url.password || url.port || raw !== expected)
    return {
      error: `要逐字写成 ${expected}（https、小写主机名，不带末尾斜杠、端口、路径、问号、井号或末尾点），现在是 ${raw}`,
    }
  if (PLACEHOLDER_HOST.test(host))
    return { error: `主机 ${host} 是占位值，改成 https://<生产主域>` }
  return { host }
}

/** @returns {string[]} 问题列表，空表示通过。`front` 为 readFront 的结果，旧结构为 null。 */
export function checkProductionDomain({ wrangler, front = null, productionUrl }) {
  const problems = []
  const app = siteRoot(wrangler?.env?.production?.vars?.APP_URL)
  if (app.error) problems.push(`${MAIN_CONFIG} 生产段 vars.APP_URL：${app.error}`)
  const live = siteRoot(productionUrl)
  if (live.error) problems.push(`${WORKFLOW} 的 PRODUCTION_URL：${live.error}`)
  if (app.host && live.host && live.host !== app.host)
    problems.push(
      `${WORKFLOW} 的 PRODUCTION_URL 主机 ${live.host} 与 ${MAIN_CONFIG} 生产 APP_URL 的主机 ${app.host} 不一致；两处都改成同一个生产主域`,
    )
  return [
    ...problems,
    ...domainProblems({
      routes: front ? front.declared : effectiveRoutes(wrangler, 'production'),
      host: app.host ?? live.host,
      environment: 'production',
      legacy: !front,
    }),
  ]
}

if (isMain(import.meta.url)) {
  const rootIndex = process.argv.indexOf('--root')
  const root = rootIndex > 0 ? (process.argv[rootIndex + 1] ?? '.') : '.'
  const wrangler = parseJsonc(readFileSync(join(root, MAIN_CONFIG), 'utf8'))
  const problems = checkProductionDomain({
    wrangler,
    front: readFront(root, 'production'),
    productionUrl: process.env.PRODUCTION_URL,
  })
  for (const problem of problems) console.error(problem)
  if (problems.length) {
    console.error(
      '生产域名未配置好，已在迁移和部署之前停止：本次发布没有改动数据库和线上版本，改好后重新发布即可。',
    )
    process.exit(1)
  }
  console.log(`生产域名检查通过：${siteRoot(process.env.PRODUCTION_URL).host}`)
}

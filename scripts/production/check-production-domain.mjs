import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isMain } from '../lib/is-main.mjs'
import { parseJsonc } from './check-wrangler-envs.mjs'

/**
 * 生产发布前核对生产域名：新项目由生成器把 web 生产自定义域名与发布流水线的 PRODUCTION_URL 设成占位值
 * （configure-production-domain.invalid / configure-production-url.invalid），忘了改时首发会在挂自定义域名这一步失败，
 * 而此时数据库迁移已经跑完。生产发布流水线第一步运行本检查，不合格就在迁移前失败。
 * 模板仓库的 pnpm check 不跑它：生成项目的生产段要保留占位，等上线前由项目自己填写。
 *
 * 规则：生产 APP_URL 与 PRODUCTION_URL 都是 https 的站点根地址（无路径、查询、片段），主机相同，这个主机就是主域；
 * routes 里必须有主域且 custom_domain: true（健康检查和冒烟直接请求它）；另外只允许主域对应的裸域或 www 别名
 * （常见的 www 跳转），其他域名和占位值一律拒绝。域名末尾的点按 DNS 规范去掉后再判断。
 */
const PLACEHOLDER = /(^|\.)(invalid|example|test|localhost)$/
const WRANGLER = 'apps/web/wrangler.jsonc'
const WORKFLOW = '.github/workflows/deploy-production.yml'

export function normalizeHost(host) {
  return String(host ?? '')
    .trim()
    .toLowerCase()
    .replace(/\.+$/, '')
}

/** 解析为 https 站点根地址；不合格返回 { error } */
export function siteRoot(value) {
  let url
  try {
    url = new URL(String(value ?? ''))
  } catch {
    return { error: '不是有效地址' }
  }
  if (url.protocol !== 'https:') return { error: '必须使用 https' }
  if (url.username || url.password) return { error: '不能带用户名或口令' }
  if (url.pathname !== '/' || url.search || url.hash)
    return { error: '必须是站点根地址，不能带路径、查询或片段（健康检查会拼在它后面）' }
  const host = normalizeHost(url.hostname)
  if (!host) return { error: '缺少主机名' }
  if (PLACEHOLDER.test(host)) return { error: `主机 ${host} 是占位值` }
  return { host }
}

const aliasOf = (host) => (host.startsWith('www.') ? host.slice(4) : `www.${host}`)

/** @returns {string[]} 问题列表，空表示通过 */
export function checkProductionDomain({ wrangler, productionUrl }) {
  const problems = []
  const production = wrangler?.env?.production ?? {}
  const app = siteRoot(production.vars?.APP_URL)
  if (app.error)
    problems.push(`${WRANGLER} 生产段 vars.APP_URL：${app.error}，改成 https://<生产主域>`)
  const live = siteRoot(productionUrl)
  if (live.error)
    problems.push(`${WORKFLOW} 的 PRODUCTION_URL：${live.error}，改成 https://<生产主域>`)
  const primary = app.host
  if (primary && live.host && live.host !== primary)
    problems.push(
      `${WORKFLOW} 的 PRODUCTION_URL 主机 ${live.host} 与 ${WRANGLER} 生产 APP_URL 的主机 ${primary} 不一致；两处都改成同一个生产主域`,
    )
  const routes = (production.routes ?? []).map((route) => ({
    host: normalizeHost(route?.pattern),
    custom: route?.custom_domain === true,
  }))
  if (routes.length === 0)
    problems.push(
      `${WRANGLER} 生产段没有 routes：加上 { "pattern": "<生产主域>", "custom_domain": true }`,
    )
  for (const route of routes) {
    if (PLACEHOLDER.test(route.host))
      problems.push(`${WRANGLER} 生产段 routes 里的 ${route.host} 是占位值，改成生产主域`)
    else if (primary && route.host !== primary && route.host !== aliasOf(primary))
      problems.push(
        `${WRANGLER} 生产段 routes 里的 ${route.host} 既不是生产主域 ${primary}，也不是它的裸域或 www 别名`,
      )
  }
  if (primary && !PLACEHOLDER.test(primary) && routes.length) {
    const main = routes.find((route) => route.host === primary)
    if (!main) problems.push(`${WRANGLER} 生产段 routes 缺少生产主域 ${primary}（与 APP_URL 一致）`)
    else if (!main.custom)
      problems.push(`${WRANGLER} 生产段 routes 里的 ${primary} 要设 "custom_domain": true`)
  }
  return problems
}

if (isMain(import.meta.url)) {
  const rootIndex = process.argv.indexOf('--root')
  const root = rootIndex > 0 ? (process.argv[rootIndex + 1] ?? '.') : '.'
  const wrangler = parseJsonc(readFileSync(join(root, WRANGLER), 'utf8'))
  const problems = checkProductionDomain({ wrangler, productionUrl: process.env.PRODUCTION_URL })
  for (const problem of problems) console.error(problem)
  if (problems.length) {
    console.error(
      '生产域名未配置好，已在迁移和部署之前停止：本次发布没有改动数据库和线上版本，改好后重新发布即可。',
    )
    process.exit(1)
  }
  console.log(`生产域名检查通过：${siteRoot(process.env.PRODUCTION_URL).host}`)
}

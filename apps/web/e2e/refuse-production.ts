import { existsSync, readFileSync } from 'node:fs'
import { parseJsonc } from '../../../scripts/production/check-wrangler-envs.mjs'

type WranglerConfig = {
  env?: {
    production?: { routes?: (string | { pattern?: string })[]; vars?: { APP_URL?: string } }
  }
}

/** 正式站域名可能写在主 Worker 或前置 Worker 的配置里；项目没有的那份跳过 */
const WRANGLER_FILES = ['../wrangler.jsonc', '../wrangler.front.jsonc']
/** 保留的假域名，始终当作正式站：scripts/check-e2e-targets.mjs 拿它试加载，确认防护还在，不必用真实域名 */
const PROBE_HOST = 'production.invalid'

/** 裸域与 www 当作同一个站：其中一个常由部署配置之外的规则跳转到另一个 */
const hostOf = (address: string) => {
  try {
    const url = new URL(address.includes('://') ? address : `https://${address}`)
    return url.hostname.replace(/\.+$/, '').replace(/^www\./, '')
  } catch {
    return ''
  }
}

/** 仓库自己声明的正式环境域名：env.production 的 routes 与 APP_URL，去掉开头的 www. */
export function productionHosts(configs: readonly string[]): string[] {
  const addresses = configs.flatMap((text) => {
    const production = (parseJsonc(text) as WranglerConfig).env?.production
    const routes = (production?.routes ?? []).map((route) =>
      typeof route === 'string' ? route : (route.pattern ?? ''),
    )
    return [...routes, production?.vars?.APP_URL ?? '']
  })
  return [...new Set(addresses.map(hostOf))].filter(Boolean)
}

/**
 * 预发用例会注册、付款和写库：STAGING_URL 填成正式站，或与 PRODUCTION_URL 同时设置时拒绝。
 * 所有接受 STAGING_URL 的 Playwright 配置都要调用。
 */
export function refuseProductionAsStaging(suite: string) {
  const { STAGING_URL: staging, PRODUCTION_URL: production } = process.env
  if (!staging) return
  if (production)
    throw new Error(
      `${suite} runs against one target; unset STAGING_URL or PRODUCTION_URL and retry`,
    )
  const configs = WRANGLER_FILES.map((path) => new URL(path, import.meta.url))
    .filter((url) => existsSync(url))
    .map((url) => readFileSync(url, 'utf8'))
  if ([PROBE_HOST, ...productionHosts(configs)].includes(hostOf(staging)))
    throw new Error(
      `${suite} writes data and STAGING_URL points to production; unset STAGING_URL and retry`,
    )
}

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isPlaceholderId } from '../deploy/resources-lib.mjs'
import { isMain } from '../lib/is-main.mjs'

/**
 * add-cloud-production-neon 2.1：web / jobs 的 env.production 与 env.staging（不带预发时为顶层）绑定名集合一致，
 * production 不含任何 staging 资源 ID 或名称，且不设 PAYMENT_MODE（Q9 前关闭支付）、AI_FAULT_INJECTION（生产禁止）
 * 与 UI_PREVIEW（组件预览页 /dev/ui 只在开发与 staging 开放，openspec add-ui-design-system D6）；
 * 不用原生限流绑定（ratelimits）：主 Worker 放置后拦不住，限流一律经计数 Worker（绑定由 check-front-worker.mjs 核对）。
 */
const repoRoot = fileURLToPath(new URL('../../', import.meta.url))
/** 各 Cron 档位独有的触发器；档位与 triggers 不一致时 Worker 运行期会拒绝触发。 */
const CRON_PROFILE_TRIGGERS = { reduced: '*/30 * * * *', default: '*/5 * * * *' }
const FORBIDDEN_PRODUCTION_VARS = ['PAYMENT_MODE', 'AI_FAULT_INJECTION', 'UI_PREVIEW']
/**
 * version_metadata 不从顶层继承：web 的每个环境都要声明 CF_VERSION_METADATA，健康接口才回报 Worker 版本，
 * 发布后核对（scripts/deploy/verify-activation.mjs）才能比对。逐环境核对，不靠 staging 与 production 互比。
 */
const REQUIRED_VERSION_METADATA = { web: 'CF_VERSION_METADATA' }

/** 去掉 JSONC 注释与尾逗号；字符串内的 `//`（如 URL）保持不变 */
export function parseJsonc(text) {
  let out = ''
  let inString = false
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i]
    if (inString) {
      out += char
      if (char === '\\') {
        out += text[i + 1]
        i += 1
      } else if (char === '"') inString = false
    } else if (char === '"') {
      inString = true
      out += char
    } else if (char === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i += 1
      out += '\n'
    } else if (char === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2)
      // 未闭合的块注释：indexOf 为 -1 会把下标拉回开头死循环，直接报解析错误
      if (end < 0) throw new SyntaxError(`Unterminated /* comment at offset ${i}`)
      i = end + 1
    } else if (char === '}' || char === ']') {
      // 走到这里的末尾逗号一定在字符串外：字符串以引号结尾
      const before = out.trimEnd()
      out = (before.endsWith(',') ? before.slice(0, -1) : out) + char
    } else out += char
  }
  return JSON.parse(out)
}

/**
 * PLAUSIBLE_SITES 解析：与 packages/config/src/analytics.ts 同一规则（门禁是 .mjs，只能复制一份），
 * 两份实现由 packages/config/src/plausible-sites.cases.json 的同一组用例约束一致。
 */
export function normalizeSiteHost(host) {
  return host
    .trim()
    .toLowerCase()
    .replace(/:\d+$/, '')
    .replace(/\.$/, '')
    .replace(/^www\./, '')
}

export function parsePlausibleSites(raw) {
  const sites = {}
  if (!raw?.trim()) return { sites }
  for (const item of raw.split(',')) {
    const entry = item.trim()
    const at = entry.indexOf('=')
    if (at < 0) return { error: `entry "${entry}" has no "="` }
    const host = normalizeSiteHost(entry.slice(0, at))
    const site = entry.slice(at + 1).trim()
    if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/.test(host))
      return { error: `entry "${entry}" has an invalid host` }
    if (!/^[^\s=,]+$/.test(site)) return { error: `entry "${entry}" has an invalid site` }
    if (Object.hasOwn(sites, host)) return { error: `host ${host} is mapped twice` }
    sites[host] = site
  }
  return { sites }
}

export function resolvePlausibleSite(sites, fallback, host) {
  const key = normalizeSiteHost(host)
  return sites && Object.hasOwn(sites, key) ? (sites[key] ?? fallback) : fallback
}

/** 一个环境会上报到的全部 site：映射值加上兜底 PLAUSIBLE_DOMAIN；映射无法解析时为空。 */
function plausibleSiteIds(vars = {}) {
  const parsed = parsePlausibleSites(vars.PLAUSIBLE_SITES)
  return new Set(
    [...Object.values(parsed.sites ?? {}), vars.PLAUSIBLE_DOMAIN ?? ''].filter(Boolean),
  )
}

/** pvuv 单站 site id 的格式：与映射值相同（packages/config/src/analytics.ts 的 SITE_PATTERN）。 */
const PVUV_SITE_PATTERN = /^[^\s=,]+$/

/** 一个环境会上报到的全部 pvuv site：映射值加上兜底 PVUV_SITE；映射无法解析时只取兜底。 */
export function pvuvSiteIds(vars = {}) {
  const parsed = parsePlausibleSites(vars.PVUV_SITES)
  return new Set(
    [...Object.values(parsed.sites ?? {}), vars.PVUV_SITE?.trim() ?? ''].filter(Boolean),
  )
}

/**
 * pvuv 配置（add-growth-autoprovision 决策 7）：PVUV_SITES 与 PLAUSIBLE_SITES 同一格式，PVUV_SITE 为单个 site id；
 * staging 与 production 不得共用任何一个 pvuv site id，否则测试流量会计入生产站。
 */
export function checkPvuvVars(app, staging, production = {}) {
  const problems = []
  // staging 为 undefined 表示仓库没有预发：只校验生产自己的映射
  for (const [environment, vars = {}] of [
    ...(staging === undefined ? [] : [['staging', staging]]),
    ['production', production],
  ]) {
    const parsed = parsePlausibleSites(vars.PVUV_SITES)
    if (parsed.error) problems.push(`${app}: env.${environment} PVUV_SITES ${parsed.error}`)
    const site = vars.PVUV_SITE?.trim()
    if (site && !PVUV_SITE_PATTERN.test(site))
      problems.push(`${app}: env.${environment} PVUV_SITE "${site}" is not a valid site id`)
  }
  const productionSites = pvuvSiteIds(production)
  for (const site of staging === undefined ? [] : pvuvSiteIds(staging))
    if (productionSites.has(site))
      problems.push(`${app}: staging and production share pvuv site ${site}`)
  return problems
}

export function bindingNames(env = {}) {
  const names = [
    ...(env.ai ? [`ai:${env.ai.binding}`] : []),
    ...(env.r2_buckets ?? []).map((item) => `r2:${item.binding}`),
    ...(env.kv_namespaces ?? []).map((item) => `kv:${item.binding}`),
    ...(env.hyperdrive ?? []).map((item) => `hyperdrive:${item.binding}`),
    ...(env.workflows ?? []).map((item) => `workflow:${item.binding}`),
    ...(env.queues?.producers ?? []).map((item) => `queue-producer:${item.binding}`),
    ...(env.queues?.consumers ?? []).map((_item, index) => `queue-consumer:${index}`),
    ...(env.durable_objects?.bindings ?? []).map((item) => `durable-object:${item.name}`),
  ]
  return names.sort()
}

/** 收集 env 中所有字符串值，用于查找 staging 资源泄漏 */
function strings(value, out = []) {
  if (typeof value === 'string') out.push(value)
  else if (Array.isArray(value)) for (const item of value) strings(item, out)
  else if (value && typeof value === 'object')
    for (const item of Object.values(value)) strings(item, out)
  return out
}

export function checkEnvs(app, config) {
  const problems = []
  const staging = config.env?.staging
  const production = config.env?.production
  if (!production) return [`${app}: env.production is required`]
  // 绑定不从顶层继承：有预发时与 staging 比对；不带预发的项目与顶层（本地开发）比对（drop-derived-staging D4）。
  const against = staging ? '' : ' (compared with top-level; this project has no staging)'
  const a = bindingNames(staging ?? config)
  const b = bindingNames(production)
  for (const name of a.filter((item) => !b.includes(item)))
    problems.push(`${app}: production is missing binding ${name}${against}`)
  for (const name of b.filter((item) => !a.includes(item)))
    problems.push(`${app}: production has extra binding ${name}${against}`)
  // 生产自身的规则始终执行；两环境对比只在仓库带预发时执行（drop-derived-staging D4）
  problems.push(...checkProduction(app, production))
  if (staging) problems.push(...checkStagingIsolation(app, staging, production))
  problems.push(
    ...checkPvuvVars(app, staging ? (staging.vars ?? {}) : undefined, production.vars ?? {}),
  )
  for (const key of FORBIDDEN_PRODUCTION_VARS)
    if (production.vars && key in production.vars)
      problems.push(`${app}: production must not set ${key}`)
  const environments = [
    ['top-level', config],
    ...(staging ? [['staging', staging]] : []),
    ['production', production],
  ]
  for (const [environment, env] of environments) {
    const versionBinding = REQUIRED_VERSION_METADATA[app]
    if (versionBinding && env.version_metadata?.binding !== versionBinding)
      problems.push(
        `${app}: ${environment} must declare "version_metadata": { "binding": "${versionBinding}" }`,
      )
    // jobs 不对外提供网页：公开地址与版本预览地址默认是开的，每个线上环境都要写明关闭（web 各 Worker 由 check-front-worker.mjs 核对）
    if (app === 'jobs' && environment !== 'top-level')
      for (const key of ['workers_dev', 'preview_urls'])
        if (env[key] !== false)
          problems.push(
            `jobs: ${environment} must declare "${key}": false (jobs has no public address)`,
          )
    if (env.vars && 'LOCAL_DEMO' in env.vars)
      problems.push(
        `${app}: ${environment} must not set LOCAL_DEMO (only pnpm dev:demo and preview:demo set it)`,
      )
    if ('ratelimits' in env)
      problems.push(
        `${app}: ${environment} must not declare ratelimits (it stops limiting once the Worker is placed); use rateLimiter from @saas/platform, which counts in apps/web/wrangler.limiter.jsonc`,
      )
  }
  // 成本基线（docs/runbooks/production-neon.md §4）：五分钟心跳会让 Neon 常驻，恢复默认档须显式声明。
  if (app === 'jobs') {
    const profile = production.vars?.CRON_PROFILE
    const crons = production.triggers?.crons ?? []
    if (!Object.hasOwn(CRON_PROFILE_TRIGGERS, profile))
      problems.push('jobs: production CRON_PROFILE must be declared as reduced or default')
    else if (
      Object.entries(CRON_PROFILE_TRIGGERS).some(
        ([name, trigger]) => crons.includes(trigger) !== (name === profile),
      )
    )
      problems.push(`jobs: production crons do not match CRON_PROFILE=${profile}`)
  }
  return problems
}

/** 生产自身：不得指向预发或 workers.dev，分析站点映射必须能解析（有无预发都执行） */
function checkProduction(app, production) {
  const problems = []
  for (const value of strings(production))
    if (/-staging$|workers\.dev/.test(value))
      problems.push(`${app}: production references staging value ${value}`)
  const parsed = parsePlausibleSites(production.vars?.PLAUSIBLE_SITES)
  if (parsed.error) problems.push(`${app}: env.production PLAUSIBLE_SITES ${parsed.error}`)
  return problems
}

const routeHosts = (env) =>
  (env.routes ?? []).map((route) => normalizeSiteHost(String(route?.pattern ?? route)))

/** 预发与生产不得共用资源与站点（只在仓库带预发时适用） */
function checkStagingIsolation(app, staging, production) {
  const problems = []
  // 生成器占位 ID 不是真实资源，按共享判定排除（add-deploy-autoprovision 1.2，design 决策 3）。
  const stagingIds = new Set(
    strings(staging).filter((value) => /^[a-f0-9]{32}$/.test(value) && !isPlaceholderId(value)),
  )
  // 账号 ID 在两个环境中合法相同（R2 / Gateway 账号）
  for (const value of strings(staging.vars ?? {})) stagingIds.delete(value)
  for (const value of strings(production))
    if (stagingIds.has(value))
      problems.push(`${app}: production reuses staging resource id ${value}`)
  // 同一个域名只能归一个 Worker：两个环境写了同一个，后部署的会把它从另一边拿走。前置的域名由 check-front-worker.mjs 核对。
  const stagingHosts = new Set(routeHosts(staging))
  for (const host of routeHosts(production))
    if (stagingHosts.has(host)) problems.push(`${app}: staging and production share route ${host}`)
  // 站点串扰：staging 不得复用生产域名或分析 site，否则 sitemap / canonical / 埋点都会串站。
  if (staging.vars?.APP_URL && staging.vars.APP_URL === production.vars?.APP_URL)
    problems.push(`${app}: staging and production share APP_URL ${staging.vars.APP_URL}`)
  if (
    staging.vars?.PLAUSIBLE_DOMAIN &&
    staging.vars.PLAUSIBLE_DOMAIN === production.vars?.PLAUSIBLE_DOMAIN
  )
    problems.push(
      `${app}: staging and production share PLAUSIBLE_DOMAIN ${staging.vars.PLAUSIBLE_DOMAIN}`,
    )
  // 多站映射同样不得把 staging 的任何访问域名指向生产 site（含生产兜底），反之亦然。
  const parsed = parsePlausibleSites(staging.vars?.PLAUSIBLE_SITES)
  if (parsed.error) problems.push(`${app}: env.staging PLAUSIBLE_SITES ${parsed.error}`)
  const productionSites = plausibleSiteIds(production.vars)
  for (const site of plausibleSiteIds(staging.vars)) {
    // 两边兜底相同已在上面报告，这里只报涉及映射的共用。
    const bothFallback =
      site === staging.vars?.PLAUSIBLE_DOMAIN && site === production.vars?.PLAUSIBLE_DOMAIN
    if (productionSites.has(site) && !bothFallback)
      problems.push(`${app}: staging and production share Plausible site ${site}`)
  }
  return problems
}

/** 同一环境的 web 与 jobs 必须上报到同一站点，否则服务端事件会串到别的 site。 */
export function checkSiteVars(web, jobs) {
  const problems = []
  const environments = ['staging', 'production'].filter(
    (environment) => web.env?.[environment] || jobs.env?.[environment],
  )
  for (const environment of environments)
    for (const key of ['APP_URL', 'PLAUSIBLE_DOMAIN', 'PLAUSIBLE_HOST', 'PLAUSIBLE_SITES']) {
      const a = web.env?.[environment]?.vars?.[key]
      const b = jobs.env?.[environment]?.vars?.[key]
      if ((a ?? '') !== (b ?? ''))
        problems.push(`${environment}: web and jobs disagree on ${key} (${a ?? ''} / ${b ?? ''})`)
    }
  return problems
}

/** 读取 `root` 下 web 与 jobs 的配置并核对；读不出或不是合法 JSONC 时直接报错，不把它当成「没有问题」。 */
export function wranglerEnvProblems(root = repoRoot) {
  const configs = {}
  const problems = []
  for (const app of ['web', 'jobs']) {
    try {
      configs[app] = parseJsonc(readFileSync(resolve(root, `apps/${app}/wrangler.jsonc`), 'utf8'))
    } catch (error) {
      problems.push(`${app}: apps/${app}/wrangler.jsonc cannot be parsed (${error.message})`)
    }
  }
  if (problems.length) return problems
  return [
    ...['web', 'jobs'].flatMap((app) => checkEnvs(app, configs[app])),
    ...checkSiteVars(configs.web, configs.jobs),
  ]
}

if (isMain(import.meta.url)) {
  const problems = wranglerEnvProblems()
  for (const line of problems) console.error(line)
  process.exitCode = problems.length ? 1 : 0
}

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseJsonc, parsePlausibleSites } from '../../production/check-wrangler-envs.mjs'
import { runCommand } from './exec.mjs'

/**
 * add-growth-autoprovision 决策 2：目标站点全部来自已提交的配置，命令自己不编造。
 * 读取 apps/web/wrangler.jsonc 各环境 vars、template.config.ts 与 packages/shared 的事件字典。
 */

export const ENVIRONMENTS = ['production', 'staging']

export class TargetConfigError extends Error {
  constructor(message) {
    super(message)
    this.name = 'TargetConfigError'
  }
}

/** 从 git 远端地址取仓库名：https://github.com/o/xuanxue-saas.git、git@github.com:o/r.git 都可。 */
export function repoNameFromRemote(remote) {
  const match = /[/:]([^/:]+?)(?:\.git)?\/?$/.exec(remote?.trim() ?? '')
  return match?.[1] || undefined
}

async function gitOriginName(root, run) {
  const result = await run('git', ['-C', root, 'remote', 'get-url', 'origin'])
  return result.code === 0 ? repoNameFromRemote(result.stdout) : undefined
}

const PROJECT_NAME = /^[a-z0-9][a-z0-9._-]*$/

/**
 * 项目名决定钥匙串条目后缀（决策 11）：`--project` > `GROWTH_PROJECT` > git origin 仓库名 > 根 package.json 的 name。
 * 取仓库名而不是包名：衍生项目的包名可能是简称（xuanxue），而增长官与主人按仓库名（xuanxue-saas）存取条目。
 */
export async function resolveProjectName({ root, project, env = process.env, run = runCommand }) {
  const origin = await gitOriginName(root, run)
  const candidates = [
    ['--project', project],
    ['GROWTH_PROJECT', env.GROWTH_PROJECT],
    ['git origin', origin],
    ['package.json', readPackageName(root)],
  ]
  for (const [source, value] of candidates) {
    if (!value) continue
    const name = String(value).toLowerCase()
    if (!PROJECT_NAME.test(name))
      throw new TargetConfigError(`项目名 ${value}（${source}）含不允许的字符`)
    const warnings = []
    // 显式指定的项目名与当前仓库不一致，往往意味着在错误的仓库里运行、会写到别的项目的钥匙串条目
    if (
      origin &&
      name !== origin.toLowerCase() &&
      source !== 'git origin' &&
      source !== 'package.json'
    )
      warnings.push(
        `项目名 ${name}（来自 ${source}）与 git origin 仓库名 ${origin.toLowerCase()} 不一致，请确认没有连错项目`,
      )
    return { name, source, warnings }
  }
  throw new TargetConfigError('无法确定项目名：请传 --project')
}

function readPackageName(root) {
  try {
    return JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).name
  } catch {
    return undefined
  }
}

function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '')
  } catch {
    return undefined
  }
}

function readTemplateVersion(root) {
  try {
    return JSON.parse(readFileSync(join(root, '.template-base.json'), 'utf8')).version ?? null
  } catch {
    return null
  }
}

/** 单个环境的目标：站点地址、生产访问域名、Plausible 与 pvuv 映射。 */
export function environmentTarget(name, vars = {}, { appUrl } = {}) {
  const url = appUrl || vars.APP_URL || ''
  if (url) {
    let parsed
    try {
      parsed = new URL(url)
    } catch {
      throw new TargetConfigError(`env.${name} APP_URL 不是有效的地址`)
    }
    // 令牌会发往这个地址：除本机地址外一律要求 https
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)
    if (parsed.protocol !== 'https:' && !local)
      throw new TargetConfigError(`env.${name} APP_URL 必须是 https 地址`)
  }
  const plausible = parsePlausibleSites(vars.PLAUSIBLE_SITES)
  if (plausible.error) throw new TargetConfigError(`env.${name} PLAUSIBLE_SITES ${plausible.error}`)
  const pvuv = parsePlausibleSites(vars.PVUV_SITES)
  if (pvuv.error) throw new TargetConfigError(`env.${name} PVUV_SITES ${pvuv.error}`)
  const mapped = Object.keys(plausible.sites)
  const appHost = hostOf(url)
  return {
    name,
    appUrl: url ? url.replace(/\/+$/, '') : '',
    // 多站时取映射的键；未配置时取 APP_URL 的域名（localhost 等不可公开的地址不算访问域名）
    hosts: mapped.length > 0 ? mapped : appHost && appHost !== 'localhost' ? [appHost] : [],
    plausible: {
      host: vars.PLAUSIBLE_HOST || '',
      domain: vars.PLAUSIBLE_DOMAIN || '',
      sites: plausible.sites,
    },
    pvuv: { site: vars.PVUV_SITE || '', sites: pvuv.sites },
  }
}

async function loadAnalyticsDictionary(root) {
  const mod = await import(pathToFileURL(join(root, 'packages/shared/src/analytics.ts')).href)
  return {
    goals: mod.ANALYTICS_EVENTS.filter((event) => event !== 'page_view'),
    props: Object.keys(mod.analyticsProps()),
  }
}

async function loadAdminMcp(root, templateConfig) {
  const raw = templateConfig.plugins?.['admin-mcp']
  if (raw === undefined) return { enabled: false }
  if (!existsSync(join(root, 'plugins/admin-mcp/src/config.ts'))) return { enabled: false }
  // 字面量路径，check-deps 才能看到这个导入（已在 pluginScriptImports 登记）
  const { adminMcpConfigSchema } = await import('../../../plugins/admin-mcp/src/config.ts')
  return { enabled: true, maxTokenDays: adminMcpConfigSchema.parse(raw ?? {}).maxTokenDays }
}

/**
 * 读取全部目标。`appUrl`（selfhost 用）只作用于 `appUrlEnv` 指定的环境。
 * @returns {Promise<object>}
 */
export async function loadTargets({ root, appUrl, appUrlEnv, templateConfig } = {}) {
  const wranglerPath = join(root, 'apps/web/wrangler.jsonc')
  const wrangler = parseJsonc(readFileSync(wranglerPath, 'utf8'))
  const config =
    templateConfig ?? (await import(pathToFileURL(join(root, 'template.config.ts')).href)).default
  const environments = {}
  for (const name of ENVIRONMENTS)
    environments[name] = environmentTarget(name, wrangler.env?.[name]?.vars, {
      appUrl: appUrlEnv === name ? appUrl : undefined,
    })
  return {
    template: readTemplateVersion(root),
    environments,
    adminMcp: await loadAdminMcp(root, config),
    analytics: {
      enabled: config.features?.analytics !== false,
      ...(await loadAnalyticsDictionary(root)),
    },
  }
}

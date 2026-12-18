#!/usr/bin/env node
/**
 * add-growth-autoprovision：`pnpm growth:provision`，新站上线后在本机接入增长数据源。
 *
 *   pnpm growth:provision [--env production|staging|all] [--apply] [--only <步骤,...> | --skip <步骤,...>]
 *                         [--rotate] [--days <天>] [--project <名称>] [--manifest-dir <目录>] [--app-url <地址>]
 *                         [--timezone <时区>] [--write-config]
 *   pnpm growth:provision login google
 *
 * 默认只出计划，加 --apply 才写入；步骤、状态、退出码与密钥处理见 openspec/changes/add-growth-autoprovision/design.md
 * 决策 2、3，操作说明见 docs/runbooks/growth-provision.md。
 */
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isMain } from '../lib/is-main.mjs'
import { loginGoogle } from './google-oauth.mjs'
import { createKeychain } from './lib/keychain.mjs'
import { createRedactor } from './lib/redact.mjs'
import {
  ArgumentError,
  countedResults,
  exitCodeFor,
  runSteps,
  STATUS,
  STATUS_LABELS,
  selectSteps,
} from './lib/steps.mjs'
import {
  ENVIRONMENTS,
  foreignAppUrlNotice,
  loadTargets,
  resolveProjectName,
  TargetConfigError,
} from './lib/targets.mjs'
import { connectDatabase } from './steps/admin-token.mjs'
import { REGISTRY } from './steps/index.mjs'
import { dirtyConfigFiles } from './steps/manifest.mjs'

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url))
export const DEFAULT_MANIFEST_DIR = 'test-results/growth'

/** `all` 只展开项目实际有的环境；显式指定不存在的环境（如不带预发的项目用 --env staging）按参数错误处理 */
export function resolveEnvironments(options, targets) {
  const present = options.environments.filter((name) => targets.environments?.[name])
  if (options.env !== 'all' && present.length === 0)
    throw new ArgumentError(
      `apps/web/wrangler.jsonc 没有 env.${options.env}：本项目没有这个环境，去掉 --env ${options.env} 或改用 --env production`,
    )
  return present
}

export const USAGE = `用法：pnpm growth:provision [--env production|staging|all] [--apply]
  [--only <步骤,...> | --skip <步骤,...>] [--rotate] [--days <天>] [--project <名称>]
  [--manifest-dir <目录>] [--app-url <地址>] [--timezone <时区>] [--write-config]
       pnpm growth:provision login google
步骤：${REGISTRY.filter((step) => !step.internal)
  .map((step) => step.id)
  .join('、')}`

/** 子命令 login 的实现由各服务商模块提供（任务 4.3）。 */
export const LOGIN_PROVIDERS = { google: loginGoogle }

const VALUE_OPTIONS = {
  '--env': 'env',
  '--only': 'only',
  '--skip': 'skip',
  '--days': 'days',
  '--project': 'project',
  '--manifest-dir': 'manifestDir',
  '--app-url': 'appUrl',
  '--timezone': 'timezone',
}
const FLAG_OPTIONS = { '--apply': 'apply', '--rotate': 'rotate', '--write-config': 'writeConfig' }

const list = (value) =>
  value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)

/** 解析参数；错误抛 ArgumentError（退出码 2）。 */
export function parseArgs(argv) {
  const raw = {}
  const positional = []
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--') continue
    const [name, inline] = arg.startsWith('--') ? arg.split(/=(.*)/s, 2) : [arg]
    if (VALUE_OPTIONS[name]) {
      const value = inline ?? argv[++i]
      if (value === undefined || value === '' || value.startsWith('--'))
        throw new ArgumentError(`${name} 需要一个值\n${USAGE}`)
      if (raw[VALUE_OPTIONS[name]] !== undefined) throw new ArgumentError(`${name} 只能出现一次`)
      raw[VALUE_OPTIONS[name]] = value
    } else if (FLAG_OPTIONS[name] && inline === undefined) raw[FLAG_OPTIONS[name]] = true
    else if (arg.startsWith('-')) throw new ArgumentError(`未知参数 ${arg}\n${USAGE}`)
    else positional.push(arg)
  }

  if (positional.length > 0) {
    if (positional[0] !== 'login' || positional.length !== 2)
      throw new ArgumentError(`未知命令 ${positional.join(' ')}\n${USAGE}`)
    if (Object.keys(raw).length > 0) throw new ArgumentError('login 不接受其他参数')
    return { command: 'login', provider: positional[1] }
  }

  const env = raw.env ?? 'all'
  if (env !== 'all' && !ENVIRONMENTS.includes(env))
    throw new ArgumentError(`--env 只能是 production、staging 或 all，收到 ${env}`)
  if (raw.only && raw.skip) throw new ArgumentError('--only 与 --skip 不能同时使用')
  if (raw.appUrl) {
    if (env === 'all') throw new ArgumentError('--app-url 需要同时用 --env 指定一个环境')
    let url
    try {
      url = new URL(raw.appUrl)
    } catch {
      throw new ArgumentError('--app-url 不是有效的地址')
    }
    if (url.protocol !== 'https:') throw new ArgumentError('--app-url 必须是 https 地址')
  }
  let days
  if (raw.days !== undefined) {
    if (!/^[1-9]\d*$/.test(raw.days)) throw new ArgumentError('--days 必须是正整数')
    days = Number(raw.days)
  }
  if (raw.timezone !== undefined && !isValidTimeZone(raw.timezone))
    throw new ArgumentError(
      `--timezone ${raw.timezone} 不是有效的 IANA 时区（如 Asia/Taipei、Etc/UTC）`,
    )
  const only = raw.only ? list(raw.only) : undefined
  const skip = raw.skip ? list(raw.skip) : undefined
  // 在这里校验步骤名，参数错误统一走退出码 2
  selectSteps(REGISTRY, { only, skip })
  return {
    command: 'provision',
    environments: env === 'all' ? [...ENVIRONMENTS] : [env],
    env,
    apply: raw.apply === true,
    rotate: raw.rotate === true,
    writeConfig: raw.writeConfig === true,
    only,
    skip,
    days,
    project: raw.project,
    manifestDir: raw.manifestDir,
    appUrl: raw.appUrl,
    timezone: raw.timezone ?? 'Etc/UTC',
  }
}

/**
 * --timezone 必须是 IANA 时区名（新建 Plausible / pvuv site 时使用，远端写入前就在本地拒绝）。
 * Intl 能识别即可（含 Etc/UTC 这类别名），但不接受 `+08:00` 这类偏移量，也不接受只差大小写的写法
 * （Intl 不区分大小写，Plausible 的时区库区分）。
 */
export function isValidTimeZone(value) {
  if (typeof value !== 'string' || !/^[A-Za-z][A-Za-z0-9_+\-/]*$/.test(value)) return false
  let resolved
  try {
    resolved = new Intl.DateTimeFormat('en-US', { timeZone: value }).resolvedOptions().timeZone
  } catch {
    return false
  }
  return resolved === value || resolved.toLowerCase() !== value.toLowerCase()
}

/** 令牌期限上限与后台一致：min(365, maxTokenDays)。 */
export function resolveDays(days, adminMcp) {
  if (!adminMcp.enabled) return days ?? 90
  const max = Math.min(365, adminMcp.maxTokenDays)
  if (days === undefined) return Math.min(90, max)
  if (days > max)
    throw new ArgumentError(`--days 不能超过 ${max}（template.config.ts 的 maxTokenDays）`)
  return days
}

const ICONS = { ok: '✓', planned: '•', done: '✓', blocked: '!', failed: '✗', 'n/a': '-' }

export function formatResult(result) {
  const lines = [
    `${ICONS[result.status]} ${result.label}（${result.id}）：${STATUS_LABELS[result.status]}，${result.summary}`,
  ]
  for (const action of result.actions ?? []) lines.push(`    - ${action}`)
  for (const missing of result.missing ?? []) lines.push(`    缺少 ${missing.item}：${missing.how}`)
  return lines.join('\n')
}

/**
 * 运行命令。所有外部依赖可注入，测试不触达真实钥匙串、数据库或网络。
 * @returns {Promise<number>} 退出码
 */
export async function run(argv, deps = {}) {
  const redact = deps.redact ?? createRedactor()
  const out = deps.stdout ?? ((text) => process.stdout.write(`${text}\n`))
  const err = deps.stderr ?? ((text) => process.stderr.write(`${text}\n`))
  const log = (text) => out(redact.apply(text))
  const root = deps.root ?? REPO_ROOT
  let options
  try {
    options = parseArgs(argv)
  } catch (error) {
    if (error instanceof ArgumentError) {
      err(redact.apply(error.message))
      return 2
    }
    throw error
  }

  const env = deps.env ?? process.env
  const keychain = deps.keychain ?? createKeychain({ env, redact, run: deps.exec })

  if (options.command === 'login') {
    const login = (deps.loginProviders ?? LOGIN_PROVIDERS)[options.provider]
    if (!login) {
      err(`不支持 login ${options.provider}`)
      return 2
    }
    try {
      await login({ keychain, redact, log, env, fetch: deps.fetch ?? fetch })
      return 0
    } catch (error) {
      err(redact.apply(`login ${options.provider} 失败：${error.message}`))
      return 1
    }
  }

  let targets
  let project
  let projectInfo
  try {
    projectInfo = await resolveProjectName({ root, project: options.project, env, run: deps.exec })
    project = projectInfo.name
    targets =
      deps.targets ?? (await loadTargets({ root, appUrl: options.appUrl, appUrlEnv: options.env }))
    options.environments = resolveEnvironments(options, targets)
    options.days = resolveDays(options.days, targets.adminMcp)
  } catch (error) {
    if (error instanceof ArgumentError || error instanceof TargetConfigError) {
      err(redact.apply(error.message))
      return 2
    }
    throw error
  }
  const manifestDir = options.manifestDir ?? DEFAULT_MANIFEST_DIR
  options.manifestDir = isAbsolute(manifestDir) ? manifestDir : join(root, manifestDir)

  const registry = deps.registry ?? REGISTRY
  const selected = selectSteps(registry, { only: options.only, skip: options.skip })
  log(
    `growth:provision ${options.apply ? '执行模式' : '计划模式（加 --apply 才写入）'}；项目 ${project}（来源：${projectInfo.source}）；环境 ${options.environments.join('、')}`,
  )
  for (const warning of projectInfo.warnings ?? []) log(`警告：${warning}`)
  for (const name of options.environments) {
    const notice = foreignAppUrlNotice(targets.environments?.[name])
    if (notice) log(`提示：${notice}`)
  }
  // 在任何步骤执行之前记下配置文件的未提交改动：pvuv 的 --write-config 会在本次运行中改写它们，
  // manifest 只认运行前就有的改动（临时配置），不把本次运行自己的写入当成临时改动
  const configBaseline = options.apply ? await dirtyConfigFiles(root, deps.exec) : undefined
  const ctx = {
    root,
    project,
    configBaseline,
    targets,
    options,
    environments: options.environments,
    keychain,
    redact,
    log,
    env,
    exec: deps.exec,
    fetch: deps.fetch ?? fetch,
    now: deps.now ?? Date.now,
    connectDatabase: deps.connectDatabase ?? connectDatabase,
    tokenOps: deps.tokenOps,
  }
  const results = await runSteps(registry, selected, ctx)
  log('')
  for (const result of results.values()) log(formatResult(result))
  const code = exitCodeFor(results)
  // 内部步骤照常显示在上面，但不计入汇总数（与退出码一致）
  const counted = countedResults(results)
  const counts = Object.values(STATUS)
    .map((status) => [status, counted.filter((result) => result.status === status).length])
    .filter(([, count]) => count > 0)
    .map(([status, count]) => `${STATUS_LABELS[status]} ${count}`)
  log(`\n结果：${counts.join('，')}；退出码 ${code}`)
  return code
}

if (isMain(import.meta.url)) {
  process.exitCode = await run(process.argv.slice(2), { root: resolve(REPO_ROOT) })
}

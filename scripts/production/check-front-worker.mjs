import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mainBindingProblem } from '../deploy/front-binding.mjs'
import { limiterBindingProblem } from '../deploy/limiter-binding.mjs'
import { configuredRegion } from '../deploy/placement.mjs'
import {
  FRONT_CONFIG,
  LIMITER_CONFIG,
  MAIN_CONFIG,
  mainEntries,
  topRoutes,
} from '../deploy/release-target.mjs'
import { isMain } from '../lib/is-main.mjs'
import { normalizeSiteHost, parseJsonc } from './check-wrangler-envs.mjs'

/**
 * 前置、主 Worker 与计数 Worker 的配置规则（openspec add-front-worker design §2、§11、§14），`pnpm check` 在合并前运行：
 * - 主 Worker 每个环境没有域名和公开地址，显式写运行位置；写了地区就必须有前置，也不能再绑单独的登录 Worker；
 * - 两个环境不能写同一个域名；
 * - 前置只绑 ASSETS、同一环境的主 Worker 与版本元数据，不写运行位置；
 * - 计数 Worker 没有公开入口、运行位置和其他绑定，主 Worker 每个环境绑定同一环境的那个；
 * - 所有 Worker 的名称互不相同。
 * 静态文件的归属在构建后由 apps/web/scripts/check-static-routing.ts 检查；
 * 生产域名由 check-production-domain.mjs、数据库地区由 scripts/deploy/deploy-web.mjs 在发布前核对。
 */
const JOBS_CONFIG = 'apps/jobs/wrangler.jsonc'
/** 前置允许的配置项。用允许清单：以后新增的绑定种类默认不放行。项目钩子要用的密钥只在 secrets.required 登记名称。 */
const FRONT_KEYS = new Set([
  '$schema',
  'name',
  'main',
  'account_id',
  'compatibility_date',
  'compatibility_flags',
  'assets',
  'services',
  'version_metadata',
  'secrets',
  'routes',
  'workers_dev',
  'preview_urls',
  'observability',
  'logpush',
  'limits',
])

/** 计数 Worker 允许的配置项，同样用允许清单 */
const LIMITER_KEYS = new Set([
  '$schema',
  'name',
  'main',
  'account_id',
  'compatibility_date',
  'compatibility_flags',
  'workers_dev',
  'preview_urls',
  'migrations',
  'observability',
  'logpush',
  'limits',
])

/** 顶层（本地开发）与各部署环境 */
const scopes = (config) => [
  { label: '顶层', section: config },
  ...Object.entries(config.env ?? {}).map(([name, section]) => ({
    name,
    label: `env.${name}`,
    section,
  })),
]

function placementProblems(section) {
  if (!('placement' in section))
    return [
      '没有写 placement：写 { "region": "<地区>" }（按 scripts/deploy/placement-regions.json 的实测结果），不放置写 { "mode": "off" }',
    ]
  const region = configuredRegion(section.placement)
  if (!region)
    return [
      'placement 只能写 { "region": "<云>:<地区>" }（如 aws:us-east-1）或 { "mode": "off" }，不加其他字段',
    ]
  if (region !== 'off' && section.services?.some(({ binding }) => binding === 'AUTH_NEAR_DB'))
    return [
      '同时写了 placement 与 AUTH_NEAR_DB 绑定：主 Worker 已经在数据库旁边，登录不用再转一次，去掉 AUTH_NEAR_DB',
    ]
  return []
}

/** 密钥只登记名称：secrets 只能是 { "required": ["<密钥名>", …] } */
const namesOnly = (secrets) =>
  Object.keys(secrets ?? {}).join() === 'required' &&
  Array.isArray(secrets.required) &&
  secrets.required.every((name) => typeof name === 'string' && /^[A-Za-z_]\w*$/.test(name))

function mainProblems(main) {
  return scopes(main).flatMap(({ name, label, section }) => {
    const problems = name
      ? [...mainEntries(section, main), ...placementProblems(section)]
      : [
          ...topRoutes(section),
          ...('placement' in section ? ['不要写 placement：逐个环境写，漏写时才看得出来'] : []),
        ]
    return problems.map((text) => `${MAIN_CONFIG} ${label} ${text}`)
  })
}

function frontProblems(front, main) {
  const problems = []
  for (const { name, label, section } of scopes(front)) {
    const add = (text) => problems.push(`${FRONT_CONFIG} ${label} ${text}`)
    const target = name ? main.env?.[name] : main
    if (!target) {
      add(`在 ${MAIN_CONFIG} 没有对应的环境：两份配置的环境要一致`)
      continue
    }
    if ('placement' in section) add('不能写 placement：前置要留在访客附近')
    const extra = Object.keys(section).filter(
      (key) => !FRONT_KEYS.has(key) && key !== 'placement' && !(key === 'env' && !name),
    )
    if (extra.length)
      add(
        `不能写 ${extra.join('、')}：前置只绑 ASSETS、主 Worker 与版本元数据。数据库、KV、队列等留在主 Worker；项目钩子要用的密钥把名称写进 secrets.required`,
      )
    if ((section.assets ?? front.assets)?.binding !== 'ASSETS')
      add('的 assets.binding 应为 "ASSETS"')
    if ('secrets' in section && !namesOnly(section.secrets))
      add('的 secrets 只能写 { "required": ["<密钥名>"] }：这里只登记名称，不写值')
    const binding = mainBindingProblem(section.services, target.name)
    if (binding) add(binding)
    if (section.version_metadata?.binding !== 'CF_VERSION_METADATA')
      add('要声明 "version_metadata": { "binding": "CF_VERSION_METADATA" }，发布后靠它核对版本')
  }
  for (const name of Object.keys(main.env ?? {}))
    if (!front.env?.[name])
      problems.push(`${FRONT_CONFIG} 缺少 env.${name}：${MAIN_CONFIG} 的每个环境都要有前置`)
  return [...problems, ...sharedHostProblems(front)]
}

function limiterProblems(limiter, main) {
  const problems = []
  for (const { name, label, section } of scopes(limiter)) {
    const add = (text) => problems.push(`${LIMITER_CONFIG} ${label} ${text}`)
    if (name && !main.env?.[name]) add(`在 ${MAIN_CONFIG} 没有对应的环境：两份配置的环境要一致`)
    const extra = Object.keys(section).filter(
      (key) => !LIMITER_KEYS.has(key) && !(key === 'env' && !name),
    )
    if (extra.length)
      add(
        `不能写 ${extra.join('、')}：计数 Worker 只计数，不带公开入口、运行位置和其他绑定，对象会自动建在主 Worker 附近`,
      )
    for (const key of ['workers_dev', 'preview_urls'])
      if ((section[key] ?? limiter[key]) !== false) add(`要写明 "${key}": false，它没有公开入口`)
  }
  for (const { name, label, section } of scopes(main)) {
    const target = name ? limiter.env?.[name] : limiter
    const binding = target
      ? limiterBindingProblem(section.durable_objects, target.name)
      : `没有对应的计数 Worker：在 ${LIMITER_CONFIG} 加上 ${label}`
    if (binding) problems.push(`${MAIN_CONFIG} ${label} ${binding}`)
  }
  return problems
}

/** 同一个域名只能归一个 Worker：两个环境写了同一个，后部署的会把它从另一边拿走 */
function sharedHostProblems(front) {
  const owners = new Map()
  const problems = []
  for (const [name, section] of Object.entries(front.env ?? {})) {
    const hosts = (section.routes ?? []).map((route) =>
      normalizeSiteHost(String(route?.pattern ?? route)),
    )
    for (const host of new Set(hosts)) {
      const owner = owners.get(host)
      if (owner)
        problems.push(
          `${FRONT_CONFIG} env.${owner} 与 env.${name} 都写了域名 ${host}（带不带 www 算同一个）：后部署的会把它从另一边拿走，每个环境用自己的域名`,
        )
      else owners.set(host, name)
    }
  }
  return problems
}

/** 同名的两份配置会互相覆盖线上的 Worker；环境里漏写 name 时 Wrangler 会自己拼一个，这里要求写明 */
function nameProblems(configs) {
  const problems = []
  const owners = new Map()
  for (const [file, config] of configs)
    for (const { label, section } of scopes(config)) {
      const where = `${file} ${label}`
      if (!section.name) problems.push(`${where} 没有写 name`)
      else if (owners.has(section.name))
        problems.push(
          `${where} 与 ${owners.get(section.name)} 的 name 都是 ${section.name}：后部署的会覆盖先部署的，改成不同的名称`,
        )
      else owners.set(section.name, where)
    }
  return problems
}

/** @returns {string[]} 问题列表，空表示通过。`front`、`limiter` 为 null 表示没有这份配置。 */
export function checkFrontWorker({ main, front, limiter, jobs }) {
  const problems = mainProblems(main)
  if (front) problems.push(...frontProblems(front, main))
  else {
    problems.push(`找不到 ${FRONT_CONFIG}：主 Worker 没有公开地址，访客只能经前置访问`)
    for (const { name, label, section } of scopes(main))
      if (name && 'placement' in section && configuredRegion(section.placement) !== 'off')
        problems.push(
          `${MAIN_CONFIG} ${label} 写了 placement 却没有前置：首页等静态页会跟着搬到数据库旁边，离访客变远`,
        )
  }
  if (limiter) problems.push(...limiterProblems(limiter, main))
  else
    problems.push(`找不到 ${LIMITER_CONFIG}：登录、AI 等限流靠它计数，没有它主 Worker 部署不上去`)
  return [
    ...problems,
    ...nameProblems([
      [MAIN_CONFIG, main],
      ...(front ? [[FRONT_CONFIG, front]] : []),
      ...(limiter ? [[LIMITER_CONFIG, limiter]] : []),
      ...(jobs ? [[JOBS_CONFIG, jobs]] : []),
    ]),
  ]
}

/** 读取 `root` 下的各份配置并核对；读不出时直接报错，不当成「没有问题」。 */
export function frontWorkerProblems(root) {
  const read = (path) => parseJsonc(readFileSync(join(root, path), 'utf8'))
  return checkFrontWorker({
    main: read(MAIN_CONFIG),
    front: existsSync(join(root, FRONT_CONFIG)) ? read(FRONT_CONFIG) : null,
    limiter: existsSync(join(root, LIMITER_CONFIG)) ? read(LIMITER_CONFIG) : null,
    jobs: read(JOBS_CONFIG),
  })
}

if (isMain(import.meta.url)) {
  const problems = frontWorkerProblems(fileURLToPath(new URL('../../', import.meta.url)))
  for (const problem of problems) console.error(problem)
  process.exitCode = problems.length ? 1 : 0
}

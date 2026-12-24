import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PLACEHOLDER_REGION, placementRegion } from '../deploy/placement.mjs'
import { bindsMain, FRONT_CONFIG, MAIN_CONFIG, mainEntries } from '../deploy/release-target.mjs'
import { isMain } from '../lib/is-main.mjs'
import { parseJsonc } from './check-wrangler-envs.mjs'

/**
 * 前置 Worker 与主 Worker 的配置规则（openspec add-front-worker design §2、§11），`pnpm check` 在合并前运行：
 * - 主 Worker 每个环境没有域名和公开地址，显式写运行位置；写了地区就必须有前置，也不能再绑单独的登录 Worker；
 * - 前置只绑 ASSETS、同一环境的主 Worker 与版本元数据，不写运行位置；
 * - 所有 Worker 的名称互不相同。
 * 静态文件的归属在构建后由 apps/web/scripts/check-static-routing.ts 检查；
 * 生产域名由 check-production-domain.mjs、数据库地区由 scripts/deploy/deploy-web.mjs 在发布前核对。
 */
const JOBS_CONFIG = 'apps/jobs/wrangler.jsonc'
const REGION = /^(?:aws|gcp|azure):[a-z0-9-]+$/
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
  const { placement } = section
  if (!placement)
    return [
      '没有写 placement：写 { "region": "<地区>" }（按 scripts/deploy/placement-regions.json 的实测结果），不放置写 { "mode": "off" }',
    ]
  const region = placementRegion(placement)
  const valid =
    Object.keys(placement).length === 1 &&
    (region === 'off' || region === PLACEHOLDER_REGION || REGION.test(region ?? ''))
  if (!valid)
    return [
      'placement 只能写 { "region": "<云>:<地区>" }（如 aws:us-east-1）或 { "mode": "off" }，不加其他字段',
    ]
  if (region !== 'off' && section.services?.some(({ binding }) => binding === 'AUTH_NEAR_DB'))
    return [
      '同时写了 placement 与 AUTH_NEAR_DB 绑定：主 Worker 已经在数据库旁边，登录不用再转一次，去掉 AUTH_NEAR_DB',
    ]
  return []
}

function mainProblems(main) {
  return scopes(main).flatMap(({ name, label, section }) => {
    if (!name)
      return section.placement
        ? [`${MAIN_CONFIG} ${label} 不要写 placement：逐个环境写，漏写时才看得出来`]
        : []
    return [...mainEntries(section, main), ...placementProblems(section)].map(
      (text) => `${MAIN_CONFIG} ${label} ${text}`,
    )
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
    if (section.placement) add('不能写 placement：前置要留在访客附近')
    const extra = Object.keys(section).filter(
      (key) => !FRONT_KEYS.has(key) && key !== 'placement' && !(key === 'env' && !name),
    )
    if (extra.length)
      add(
        `不能写 ${extra.join('、')}：前置只绑 ASSETS、主 Worker 与版本元数据。数据库、KV、队列等留在主 Worker；项目钩子要用的密钥把名称写进 secrets.required`,
      )
    if ((section.assets ?? front.assets)?.binding !== 'ASSETS')
      add('的 assets.binding 应为 "ASSETS"')
    const others = (section.services ?? []).filter(({ binding }) => binding !== 'MAIN')
    if (others.length)
      add(
        `的 services 只能有 MAIN，去掉 ${others.map(({ binding }) => binding).join('、')}：前置只转给主 Worker`,
      )
    if (!bindsMain(section, target.name))
      add(`的 MAIN 绑定应指向同一环境的主 Worker ${target.name}，不写 entrypoint`)
    if (section.version_metadata?.binding !== 'CF_VERSION_METADATA')
      add('要声明 "version_metadata": { "binding": "CF_VERSION_METADATA" }，发布后靠它核对版本')
  }
  for (const name of Object.keys(main.env ?? {}))
    if (!front.env?.[name])
      problems.push(`${FRONT_CONFIG} 缺少 env.${name}：${MAIN_CONFIG} 的每个环境都要有前置`)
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

/** @returns {string[]} 问题列表，空表示通过。`front` 为 null 表示没有前置配置。 */
export function checkFrontWorker({ main, front, jobs }) {
  const problems = mainProblems(main)
  if (front) problems.push(...frontProblems(front, main))
  else {
    problems.push(`找不到 ${FRONT_CONFIG}：主 Worker 没有公开地址，访客只能经前置访问`)
    for (const { name, label, section } of scopes(main))
      if (name && placementRegion(section.placement) !== 'off')
        problems.push(
          `${MAIN_CONFIG} ${label} 写了 placement 却没有前置：首页等静态页会跟着搬到数据库旁边，离访客变远`,
        )
  }
  return [
    ...problems,
    ...nameProblems([
      [MAIN_CONFIG, main],
      ...(front ? [[FRONT_CONFIG, front]] : []),
      ...(jobs ? [[JOBS_CONFIG, jobs]] : []),
    ]),
  ]
}

/** 读取 `root` 下的三份配置并核对；读不出时直接报错，不当成「没有问题」。 */
export function frontWorkerProblems(root) {
  const read = (path) => parseJsonc(readFileSync(join(root, path), 'utf8'))
  return checkFrontWorker({
    main: read(MAIN_CONFIG),
    front: existsSync(join(root, FRONT_CONFIG)) ? read(FRONT_CONFIG) : null,
    jobs: read(JOBS_CONFIG),
  })
}

if (isMain(import.meta.url)) {
  const problems = frontWorkerProblems(fileURLToPath(new URL('../../', import.meta.url)))
  for (const problem of problems) console.error(problem)
  process.exitCode = problems.length ? 1 : 0
}

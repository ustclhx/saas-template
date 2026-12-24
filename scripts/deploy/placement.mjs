/**
 * 主 Worker 运行位置的发布核对（openspec add-front-worker design §11）。纯逻辑，不访问网络。
 *
 * 对照表 placement-regions.json：
 * - databases：键为数据库地区（Neon 的地区 ID，或自建库自取的名字），值为实测最快的放置地区 region、
 *   实际执行机房 colos、每次查库中位数 queryMs（毫秒）与实测日期 measuredOn；note 可选。
 * - environments：只给认不出地区的自建数据库用，写「环境 → databases 里的键」。
 * 不能按同名地区推断（us-east-2 的库放 us-east-1 才最快），所以表里没有就停下来先实测。
 *
 * Neon 主机名形如 <端点>[-pooler][.c-N].<地区>.<云>.neon.tech，地区 ID 为 <云>-<地区>：
 * https://neon.com/docs/introduction/regions 、https://neon.com/docs/connect/connect-from-any-app （2026-12-24 核对）
 */
import { readFileSync } from 'node:fs'

/** 生成器给新项目写的占位值：合并前检查放行，发布前在这里停下。 */
export const PLACEHOLDER_REGION = 'configure:database-region'
const REGION = /^(?:aws|gcp|azure):[a-z0-9-]+$/
const TABLE = 'scripts/deploy/placement-regions.json'
const FIELD = (environment) => `apps/web/wrangler.jsonc 的 env.${environment}.placement`

export const placementTable = () =>
  JSON.parse(readFileSync(new URL('./placement-regions.json', import.meta.url), 'utf8'))

/** 从数据库主机名认出地区 ID；认不出返回 null。 */
export function databaseRegion(host) {
  const match = /\.([a-z0-9-]+)\.(aws|azure|gcp)\.neon\.tech$/.exec(
    String(host ?? '').toLowerCase(),
  )
  return match ? `${match[2]}-${match[1]}` : null
}

/**
 * 把接口返回的 placement 统一成一个可比较的值：地区名或 'off'。
 * 本项目不用的写法（smart、host、hostname）返回 null。配置的写法用 configuredRegion 核对。
 */
export function placementRegion(placement) {
  if (!placement || placement.mode === 'off') return 'off'
  if (placement.mode && placement.mode !== 'targeted') return null
  return placement.region ?? placement.target?.[0]?.region ?? null
}

/** 配置里只认两种写法：{ "region": "<云>:<地区>" }（含占位值）与 { "mode": "off" }；返回地区或 'off'，其余返回 null。 */
export function configuredRegion(placement) {
  const [entry, ...rest] = Object.entries(placement ?? {})
  if (!entry || rest.length) return null
  const [key, value] = entry
  if (key === 'mode') return value === 'off' ? 'off' : null
  const known = typeof value === 'string' && (value === PLACEHOLDER_REGION || REGION.test(value))
  return key === 'region' && known ? value : null
}

/** 只取对象自己的键：地区与环境名来自外部，不能命中继承属性 */
const own = (object, key) => (object && Object.hasOwn(object, key) ? object[key] : undefined)

/** 写进日志的放置地区：只写对照表里登记过的，其他值一律不回显。 */
export const regionText = (region, table = placementTable()) =>
  region === 'off' || Object.values(table.databases ?? {}).some((entry) => entry.region === region)
    ? region
    : '没有登记的地区'

/**
 * 发布前核对。`hosts` 为主 Worker 全部 Hyperdrive 的数据库主机名（经 Workers VPC 时为 null），只用来认地区，不进任何返回文字。
 * 返回 { problem } 或 { message }。
 */
export function checkPlacement({ placement, hosts, environment, table = placementTable() }) {
  const field = FIELD(environment)
  const region = configuredRegion(placement)
  if (region === null)
    return { problem: `${field} 只能写 { "region": "<地区>" } 或 { "mode": "off" }` }
  const regions = [...new Set(hosts.map(databaseRegion))]
  if (regions.length > 1)
    return { problem: `env.${environment} 的 Hyperdrive 指向不同地区的数据库，先统一再发布` }
  const database = regions[0] ?? own(table.environments, environment)
  if (!database)
    return {
      problem: `认不出 env.${environment} 的数据库在哪个地区（不是 Neon）：在 ${TABLE} 的 environments 写上 "${environment}": "<databases 里的键>"`,
    }
  const entry = own(table.databases, database)
  if (!entry)
    return {
      problem:
        `数据库所在地区在 ${TABLE} 里没有实测结果，不能按同名地区猜。` +
        `先在数据库控制台看它的地区，按 docs/07-infrastructure.md「主 Worker 的运行位置」实测后加进 databases，再把 region 填到 ${field}`,
    }
  if (region === PLACEHOLDER_REGION)
    return {
      problem: `${field} 还是占位值：数据库在 ${database}，按 ${TABLE} 应写 { "region": "${entry.region}" }`,
    }
  if (region !== entry.region)
    return {
      problem: `数据库在 ${database}，按 ${TABLE} 主 Worker 应放在 ${entry.region}，${field} 写的是 ${regionText(region, table)}`,
    }
  return { message: `数据库在 ${database}，主 Worker 放在 ${region}，与实测对照表一致` }
}

/** 某个放置地区的预期机房与查库耗时；多个数据库地区用同一放置地区时机房取并集、耗时取最大。 */
export function placementReference(region, table = placementTable()) {
  const entries = Object.values(table.databases ?? {}).filter((entry) => entry.region === region)
  if (!entries.length) return null
  return {
    colos: [...new Set(entries.flatMap((entry) => entry.colos))],
    queryMs: Math.max(...entries.map((entry) => entry.queryMs)),
  }
}

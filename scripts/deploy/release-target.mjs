/**
 * 前置 Worker 发布：读出目标提交要部署什么、公开域名现在归谁，由此决定部署顺序（openspec add-front-worker design §5）。
 * 只读，不改任何东西。
 *
 * | 顺序 | 条件 | 步骤 |
 * |---|---|---|
 * | switch 首次切换 | 有域名还归主 Worker | 前置 → 主 Worker |
 * | daily 日常 | 公开域名已归前置 | 主 Worker → 前置 |
 * | first 首次上线 | 公开域名还没有归属 | 主 Worker → 前置 |
 * | legacy 旧结构 | 目标提交没有 wrangler.front.jsonc | 只部署 web，由它取回域名 |
 *
 * 首次切换先部署前置：旧主 Worker 自己能处理闸门与静态页，新主 Worker 不能直接面对访客。
 * 必须在部署前核对归属：wrangler 在流水线里会直接接管归别的 Worker 的域名、覆盖同名 DNS 记录
 * （wrangler 4.146.0 源码 publishCustomDomains，非交互时 override_existing_origin 与 override_existing_dns_record 均为 true）。
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseJsonc } from '../production/check-wrangler-envs.mjs'
import { envSection, namingFromWorker } from './resources-lib.mjs'

const MAIN_CONFIG = 'apps/web/wrangler.jsonc'
const FRONT_CONFIG = 'apps/web/wrangler.front.jsonc'

/** 部署前能预见的问题：抛出时线上没有任何改动。 */
export class ReleaseBlocked extends Error {
  constructor(problems) {
    super([problems].flat().join('\n'))
    this.name = 'ReleaseBlocked'
    this.problems = [problems].flat()
  }
}

const customRoutes = (routes) =>
  (routes ?? []).filter((route) => route?.custom_domain === true && route.pattern)

export const customDomains = (routes) =>
  customRoutes(routes).map((route) => route.pattern.toLowerCase())

/** 路由规则是否覆盖某个域名（只看主机部分）：https://developers.cloudflare.com/workers/configuration/routing/routes/#matching-behavior */
export function routeCovers(pattern, host) {
  const target = String(pattern)
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .split('/')[0]
  const expression = target.split('*').map((part) => part.replace(/[.\\+?^${}()|[\]]/g, '\\$&'))
  return new RegExp(`^${expression.join('.*')}$`).test(host)
}

/**
 * 目标提交在该环境要部署的 Worker 与域名。主 Worker 取资源解析写出的 wrangler.deploy.json（Hyperdrive ID 已解析）。
 * `toolsRoot` 为发布脚本自己的检出：旧提交里没有前置名称，从那里取，才能认出现在持有域名的前置。
 */
export function loadTarget({ root, environment, url, toolsRoot = root }) {
  const deployConfig = join(root, 'apps', 'web', 'wrangler.deploy.json')
  if (!existsSync(deployConfig))
    throw new ReleaseBlocked(
      '找不到 apps/web/wrangler.deploy.json：先运行 scripts/deploy/resources.mjs 解析部署资源',
    )
  const config = JSON.parse(readFileSync(deployConfig, 'utf8'))
  const section = envSection(config, environment)
  // routes 与 placement 会从顶层继承
  const routes = section.routes ?? config.routes ?? []
  const main = {
    name: section.name,
    domains: customDomains(routes),
    placement: section.placement ?? config.placement,
    hyperdrive: (section.hyperdrive ?? []).map((item) => item.id),
  }
  const host = new URL(url).hostname
  const front = readFront(root, environment)
  if (!front) {
    if (!main.domains.includes(host) && (main.domains.length || !host.endsWith('.workers.dev')))
      throw new ReleaseBlocked(
        `旧提交的 ${MAIN_CONFIG} env.${environment} 没有声明公开域名 ${host}，部署它拿不回域名：换一个声明了该域名的提交`,
      )
    const naming = namingFromWorker(main.name)
    const current = readFront(toolsRoot, environment)
    return {
      structure: 'legacy',
      host,
      main,
      front: { name: current?.name ?? `${naming.prefix}web-front${naming.suffix}` },
      domains: main.domains,
    }
  }
  const problems = []
  if (routes.length)
    problems.push(
      `${MAIN_CONFIG} env.${environment} 不能有 routes：主 Worker 部署时会把域名从前置抢回去，移到 ${FRONT_CONFIG}`,
    )
  if (front.service !== main.name)
    problems.push(
      `${FRONT_CONFIG} env.${environment} 的 MAIN 绑定指向 ${front.service ?? '（没有）'}，应为 ${main.name}`,
    )
  if (front.routes.length !== front.domains.length)
    problems.push(`${FRONT_CONFIG} env.${environment} 的 routes 每条都要写 "custom_domain": true`)
  if (!front.domains.includes(host))
    problems.push(`${FRONT_CONFIG} env.${environment} 的 routes 没有公开域名 ${host}`)
  if (problems.length) throw new ReleaseBlocked(problems)
  return { structure: 'front', host, main, front, domains: front.domains }
}

function readFront(root, environment) {
  const path = join(root, FRONT_CONFIG)
  if (!existsSync(path)) return null
  const config = parseJsonc(readFileSync(path, 'utf8'))
  const section = envSection(config, environment)
  const routes = section.routes ?? config.routes ?? []
  return {
    name: section.name,
    service: section.services?.find((item) => item.binding === 'MAIN')?.service,
    routes,
    domains: customDomains(routes),
  }
}

const ADDRESS_RECORDS = ['A', 'AAAA', 'CNAME']

/**
 * 查清每个公开域名的归属并返回部署顺序；归别的 Worker、被路由截走或已有普通 DNS 记录时抛 ReleaseBlocked。
 * 只有还没有归属的域名才查 Zone 与 DNS 记录，所以日常发布的令牌不需要 Zone Read 与 DNS Read。
 */
export async function planRelease({ target, api, dns }) {
  const { main, front, structure } = target
  const serving = structure === 'legacy' ? main.name : front.name
  const problems = []
  const owners = new Map()
  const zones = new Map()
  for (const host of target.domains) {
    const record = await api.workerDomain(host)
    owners.set(host, record?.service ?? null)
    if (record && record.service !== main.name && record.service !== front.name) {
      problems.push(
        `域名 ${host} 现在归 Worker ${record.service}，不属于本项目（${main.name}、${front.name}），已停止，没有接管。确认不再需要后在 Cloudflare 控制台解除绑定，或换一个域名`,
      )
      continue
    }
    let zoneId = record?.zoneId
    if (!record) {
      const zone = await dns.findZone(host)
      if (!zone) {
        problems.push(
          `在这个 Cloudflare 账号里找不到 ${host} 所在的 Zone：先添加域名，或给令牌加上该 Zone 的 Zone Read`,
        )
        continue
      }
      zoneId = zone.id
      const types = (await dns.listRecords(zoneId, { name: host }))
        .map((item) => item.type)
        .filter((type) => ADDRESS_RECORDS.includes(type))
      if (types.length) {
        problems.push(
          `域名 ${host} 已有普通 DNS 记录（${[...new Set(types)].join('、')}），继续部署会覆盖它，已停止。确认不再需要后先删掉该记录`,
        )
        continue
      }
    }
    if (!zones.has(zoneId)) zones.set(zoneId, await api.zoneRoutes(zoneId))
    for (const route of zones.get(zoneId))
      if (route.script && route.script !== serving && routeCovers(route.pattern, host))
        problems.push(
          `路由 ${route.pattern} 把 ${host} 的请求交给 Worker ${route.script}，它优先于自定义域名，部署后 ${serving} 收不到请求：先在 Cloudflare 控制台删掉这条路由`,
        )
  }
  if (problems.length) throw new ReleaseBlocked(problems)
  if (structure === 'legacy') return 'legacy'
  if ([...owners.values()].includes(main.name)) return 'switch'
  return owners.get(target.host) === front.name ? 'daily' : 'first'
}

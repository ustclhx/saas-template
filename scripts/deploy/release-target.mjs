/**
 * 前置 Worker 发布：读出目标提交要部署什么、公开域名现在归谁，由此决定部署顺序（openspec add-front-worker design §5）。
 * 只读，不改任何东西。中断后重跑时按当时的归属重新决定，不另存进度。
 *
 * | 控制面与探测 | 顺序 |
 * |---|---|
 * | 主 Worker 已在用自己的公开地址对外服务，而配置里的域名都没有归属 | blocked：停下，不改动任何东西 |
 * | 主 Worker 不存在，或配置里的域名都没有归属（主 Worker 没有在对外服务） | first：主 Worker → 前置 |
 * | 任一域名仍归主 Worker（含只切了一部分） | switch：前置 → 逐域证明 → 主 Worker |
 * | 域名全归前置且启用，每个域名都能证明由前置处理 | daily：主 Worker → 前置 |
 * | 其余：有域名停用、证明不了，或部分归前置、部分没有归属 | repair：前置 → 逐域证明 → 主 Worker |
 * | 目标提交没有 wrangler.front.jsonc（旧结构） | legacy：只部署 web，由它取回域名 |
 *
 * 目标提交有计数 Worker（wrangler.limiter.jsonc）时，每种顺序都先部署它：主 Worker 绑定的 Worker 不存在时 Cloudflare 拒绝部署
 * （错误码 10061，2026-12-28 实测）。它没有公开入口，也不依赖别的 Worker；退回没有它的旧提交时留在线上不动。
 *
 * blocked 时不能照 first 走：更新主 Worker 会先关掉它的公开地址，前置接管之前网站没有入口。
 * 旧主 Worker 自己能处理闸门与静态页，新主 Worker 不能直接面对访客，所以前置没有接住全部域名之前不更新主 Worker。
 * 必须在部署前核对归属：wrangler 在流水线里会直接接管归别的 Worker 的域名、覆盖同名 DNS 记录
 * （wrangler 4.146.0 源码 publishCustomDomains，非交互时 override_existing_origin 与 override_existing_dns_record 均为 true）。
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseJsonc } from '../production/check-wrangler-envs.mjs'
import { CloudflareApiError } from './cloudflare-api.mjs'
import { mainBindingProblem } from './front-binding.mjs'
import { limiterBindingProblem } from './limiter-binding.mjs'
import { envSection, namingFromWorker } from './resources-lib.mjs'

export const MAIN_CONFIG = 'apps/web/wrangler.jsonc'
export const FRONT_CONFIG = 'apps/web/wrangler.front.jsonc'
export const JOBS_CONFIG = 'apps/jobs/wrangler.jsonc'
export const LIMITER_CONFIG = 'apps/web/wrangler.limiter.jsonc'

/** 前置在 /api/health 响应上带的标识，值为它的构建提交；与 apps/web/src/server/front-version.ts 一致。 */
export const FRONT_COMMIT_HEADER = 'x-front-commit'

/** 能说明白的发布问题。文字只由固定内容、公开域名和配置里的名称组成，可以直接写进日志。 */
export class ReleaseBlocked extends Error {
  constructor(problems) {
    super([problems].flat().join('\n'))
    this.name = 'ReleaseBlocked'
    this.problems = [problems].flat()
  }
}

const customRoutes = (routes) =>
  (routes ?? []).filter(
    (route) => route?.custom_domain === true && route.pattern && typeof route.pattern === 'string',
  )

export const customDomains = (routes) =>
  customRoutes(routes).map((route) => route.pattern.toLowerCase())

const isCommit = (value) => /^[0-9a-f]{40}$/.test(value ?? '')
/** 日志只写格式正确的提交，其余一律不回显 */
export const commitText = (value) => (isCommit(value) ? value : '（没有或格式不对）')

/** 错误写进日志前的统一出口：只有自己拼的文字原样输出，其他异常正文可能含主机名或凭据，不转发。 */
export const errorText = (cause) =>
  cause instanceof ReleaseBlocked || cause instanceof CloudflareApiError
    ? cause.message
    : `读取或执行出错${/^E[A-Z]+$/.test(cause?.code ?? '') ? `（${cause.code}）` : ''}`

/** 读 JSON 文件；解析异常会带原文片段，换成固定文字。 */
export function readJson(path, label) {
  if (!existsSync(path)) throw new ReleaseBlocked(`找不到 ${label}`)
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    throw new ReleaseBlocked(`${label} 不是合法 JSON`)
  }
}

const NO_ROUTES = `部署时会把域名从前置抢回去，移到 ${FRONT_CONFIG}`

/** 主 Worker 顶层不许出现路由字段，不看值：各环境会继承它，环境里写空字符串也盖不掉。 */
export const topRoutes = (config) =>
  ['route', 'routes']
    .filter((key) => key in config)
    .map((key) => `不能写 ${key}：各环境会继承它，${NO_ROUTES}`)

/** 主 Worker 某个环境（或构建产物）里会让它直接对外的写法；`inherited` 为顶层配置，两个地址开关会从那里继承。 */
export function mainEntries(config, inherited = {}) {
  const problems = []
  if ('route' in config) problems.push(`不能写 route：${NO_ROUTES}`)
  if ('routes' in config && !(Array.isArray(config.routes) && config.routes.length === 0))
    problems.push(`不能有 routes（只允许不写或空数组）：${NO_ROUTES}`)
  for (const key of ['workers_dev', 'preview_urls'])
    if ((config[key] ?? inherited[key]) !== false)
      problems.push(`要写明 "${key}": false，主 Worker 只能经前置访问`)
  return problems
}

/** 配置里的完整路由声明（单数 route 与 routes 合在一起），用于逐条比较；对象按键名排序，不受书写顺序影响。 */
export const routeList = (config) =>
  [config.route, ...(config.routes ?? [])]
    .filter(Boolean)
    .map((route) =>
      typeof route === 'string'
        ? route
        : JSON.stringify(
            Object.fromEntries(Object.entries(route).sort(([a], [b]) => (a < b ? -1 : 1))),
          ),
    )

/** 前置的路由只允许 { pattern, custom_domain: true }：普通路由、停用项与 Zone 选择项都不在发布前核对的范围内。 */
export const plainDomain = (route) =>
  route?.custom_domain === true &&
  typeof route.pattern === 'string' &&
  Object.keys(route).length === 2

/** 不能真正上线的主机名：新项目的占位值与保留域名 */
export const PLACEHOLDER_HOST = /(^|\.)(invalid|example|test|localhost)$/

export const normalizeHost = (host) =>
  String(host ?? '')
    .trim()
    .toLowerCase()
    .replace(/\.+$/, '')

/** 该环境实际生效的路由条目，未整理。route 与 routes 都会从顶层继承；wrangler 忽略空的 route。 */
export function effectiveRoutes(config, environment) {
  const section = envSection(config, environment)
  return [section.route || config.route || [], section.routes ?? config.routes ?? []].flat()
}

/**
 * 公开域名的声明是否合格。发布脚本与生产域名检查共用，两边结论才一致；返回问题列表。
 * 前置：每条都是自有域名，可以有多个，公开地址的主机必须在内。
 * 旧结构（`legacy`，域名在 web 里）：只看自有域名，普通路由照旧放行。
 */
export function domainProblems({ routes, host, environment, legacy = false }) {
  const where = `${legacy ? MAIN_CONFIG : FRONT_CONFIG} env.${environment} 的 routes`
  const problems = []
  if (!legacy && !routes.every(plainDomain))
    problems.push(`${where} 每条只能写 pattern 与 "custom_domain": true，也不能另写 route`)
  for (const { pattern } of customRoutes(routes)) {
    const name = normalizeHost(pattern)
    if (PLACEHOLDER_HOST.test(name)) problems.push(`${where} 里的 ${name} 是占位值，改成真实域名`)
    else if (pattern !== name || !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(name))
      problems.push(`${where} 里的 ${pattern} 要写成小写主机名，不带协议、端口、路径或末尾点`)
  }
  const domains = customDomains(routes)
  // 旧结构没有自有域名时，公开地址可以是 workers.dev
  const onWorkersDev = legacy && !domains.length && host?.endsWith('.workers.dev')
  if (host && !domains.includes(host) && !onWorkersDev)
    problems.push(
      `${where} 没有公开域名 ${host}${legacy ? '，部署它拿不回域名：换一个声明了该域名的提交' : `：加上 { "pattern": "${host}", "custom_domain": true }`}`,
    )
  return problems
}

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
 * 目标提交在该环境要部署的 Worker 与域名，只读配置，不核对写法。`config` 为主 Worker 配置，资源解析时还没有 wrangler.deploy.json，用源配置。
 * `toolsRoot` 为发布脚本自己的检出：旧提交里没有前置名称，从那里取，才能认出现在持有域名的前置。
 */
export function describeTarget({ config, root, environment, toolsRoot = root }) {
  const section = envSection(config, environment)
  const routes = effectiveRoutes(config, environment)
  const main = {
    name: section.name,
    domains: customDomains(routes),
    routes: routeList({ routes }),
    placement: section.placement ?? config.placement,
    hyperdrive: (section.hyperdrive ?? []).map((item) => item.id),
    vars: section.vars ?? {},
  }
  const front = readFront(root, environment)
  const limiter = readLimiter(root, environment)
  if (front) return { structure: 'front', main, front, limiter, domains: front.domains }
  const naming = namingFromWorker(main.name)
  return {
    structure: 'legacy',
    main,
    limiter,
    front: {
      name: readFront(toolsRoot, environment)?.name ?? `${naming.prefix}web-front${naming.suffix}`,
    },
    domains: main.domains,
  }
}

/** 部署用的目标：主 Worker 取资源解析写出的 wrangler.deploy.json（Hyperdrive ID 已解析），写法不合格时停下。 */
export function loadTarget({ root, environment, url, toolsRoot = root }) {
  const deployConfig = join(root, 'apps', 'web', 'wrangler.deploy.json')
  if (!existsSync(deployConfig))
    throw new ReleaseBlocked(
      '找不到 apps/web/wrangler.deploy.json：先运行 scripts/deploy/resources.mjs 解析部署资源',
    )
  const config = readJson(deployConfig, 'apps/web/wrangler.deploy.json')
  const section = envSection(config, environment)
  const host = new URL(url).hostname
  const target = { ...describeTarget({ config, root, environment, toolsRoot }), host }
  const { structure, main, front, limiter } = target
  if (structure === 'legacy') {
    const routes = effectiveRoutes(config, environment)
    const problems = domainProblems({ routes, host, environment, legacy: true })
    if (problems.length) throw new ReleaseBlocked(problems)
    return target
  }
  const binding = mainBindingProblem(front.services, main.name)
  const counter = limiterBindingProblem(section.durable_objects, limiter?.name)
  const problems = [
    ...topRoutes(config).map((text) => `${MAIN_CONFIG} 顶层 ${text}`),
    ...mainEntries(section, config).map((text) => `${MAIN_CONFIG} env.${environment} ${text}`),
    ...(binding ? [`${FRONT_CONFIG} env.${environment} ${binding}`] : []),
    ...(counter ? [`${MAIN_CONFIG} env.${environment} ${counter}`] : []),
    ...domainProblems({ routes: front.declared, host, environment }),
  ]
  if (problems.length) throw new ReleaseBlocked(problems)
  return target
}

/** 读目标提交的一份 Worker 配置；没有这个文件时为 null。 */
export function readConfig(root, file) {
  const path = join(root, file)
  if (!existsSync(path)) return null
  try {
    return parseJsonc(readFileSync(path, 'utf8'))
  } catch {
    throw new ReleaseBlocked(`${file} 不是合法 JSONC`)
  }
}

/** 计数 Worker 在该环境的名称；目标提交还没有它时为 null。 */
export function readLimiter(root, environment) {
  const config = readConfig(root, LIMITER_CONFIG)
  return config && { name: envSection(config, environment).name }
}

/** 前置在该环境的名称、绑定、登记的密钥名称与域名；目标提交没有前置配置（旧结构）时为 null。`declared` 为实际生效、未整理的路由条目。 */
export function readFront(root, environment) {
  const config = readConfig(root, FRONT_CONFIG)
  if (!config) return null
  const section = envSection(config, environment)
  const routes = effectiveRoutes(config, environment)
  return {
    name: section.name,
    services: section.services,
    // wrangler 不从顶层继承 secrets
    secrets: section.secrets?.required ?? [],
    declared: routes,
    routes: routeList({ routes }),
    domains: customDomains(routes),
  }
}

/**
 * 主 Worker 现在的情况：`serving` 为它正用 workers.dev 或预览地址对外提供真正的网站。
 *
 * 只为录入密钥而建的空 Worker 不算。`wrangler secret put` 遇到不存在的 Worker 时，先上传一个没有任何绑定的空脚本再写入密钥
 * （wrangler 4.146.0 源码 createDraftWorker），密钥写入后立即部署
 * （https://developers.cloudflare.com/workers/configuration/secrets/ ，2026-12-28 核对），所以「有没有部署」分不开两者。
 * 新 Worker 的 workers.dev 默认开还是关，官方两处说法不一（接口参考写默认关，workers.dev 说明写创建时即分配），也不能作依据。
 * 能分开的是绑定：空 Worker 只有密钥，真正的主 Worker 一定还有数据库、缓存等绑定。读不到当前部署、版本或绑定时按在服务处理。
 */
export async function inspectMain({ api, name }) {
  const exposure = await api.workerExposure(name)
  if (!exposure) return { exists: false, serving: false }
  if (!exposure.workersDev && !exposure.previewUrls) return { exists: true, serving: false }
  // 没有当前部署时，还没部署过的版本仍可能在用预览地址：认不出是不是空的，同样按在服务处理
  const versions = (await api.currentDeployment(name))?.versions ?? []
  if (!versions.length) return { exists: true, serving: true }
  for (const { versionId } of versions) {
    const types = await api.versionBindingTypes(name, versionId)
    if (!types?.every((type) => type === 'secret_text')) return { exists: true, serving: true }
  }
  return { exists: true, serving: false }
}

/** 顺序为 blocked 时的说明 */
export const servingProblem = (name) =>
  `主 Worker ${name} 还在用自己的公开地址（workers.dev 或预览地址）对外服务，而固定域名还没有归任何 Worker。` +
  '现在发布会先关掉这个地址，前置接管之前网站没有入口，所以停止。' +
  `先发布一份「旧结构加固定域名」的提交：固定域名写在 ${MAIN_CONFIG} 该环境的 routes 里，还没有 ${FRONT_CONFIG}；确认网站能用固定域名打开后，再发布这个提交。` +
  '确认这个地址已经没有人用的，在 Cloudflare 控制台关掉该 Worker 的 workers.dev 与预览地址后重跑'

/** 顺序判定，见文件开头的表。`domains` 每项为 { owner: 'main' | 'front' | null, enabled, proven }。 */
export function releaseOrder({ mainExists, mainServing, domains }) {
  if (!mainExists) return 'first'
  if (domains.every((item) => !item.owner)) return mainServing ? 'blocked' : 'first'
  if (domains.some((item) => item.owner === 'main')) return 'switch'
  return domains.every((item) => item.owner === 'front' && item.enabled && item.proven)
    ? 'daily'
    : 'repair'
}

const ADDRESS_RECORDS = ['A', 'AAAA', 'CNAME']
export const routeText = (pattern) =>
  /^[a-z0-9.*:/_-]{1,200}$/i.test(pattern) ? pattern : '（含特殊字符，未列出原文）'

/**
 * 读出每个公开域名现在归谁。以下情形抛 ReleaseBlocked：域名归别的 Worker、已有普通 DNS 记录、被路由截走；
 * 前置还持有目标提交没有声明的域名；主 Worker 另有本次配置之外的入口。
 * 只有还没有归属的域名才查 Zone 与 DNS 记录，所以日常发布的令牌不需要 Zone Read 与 DNS Read。
 */
export async function inspectDomains({ target, api }) {
  const { main, front, structure } = target
  const serving = structure === 'legacy' ? main.name : front.name
  const problems = []
  const domains = []
  const zones = new Map()
  const cover = (zoneId, host) => zones.set(zoneId, [...(zones.get(zoneId) ?? []), host])
  for (const host of target.domains) {
    const record = await api.workerDomain(host)
    let owner = null
    if (record?.service === main.name) owner = 'main'
    else if (record?.service === front.name) owner = 'front'
    domains.push({ host, owner, enabled: record?.enabled ?? false })
    if (record) {
      if (owner) cover(record.zoneId, host)
      else
        problems.push(
          `域名 ${host} 现在归本项目以外的 Worker，已停止，没有接管。确认不再需要后在 Cloudflare 控制台解除绑定，或换一个域名`,
        )
      continue
    }
    const zoneId = await api.activeZone(host)
    if (!zoneId) {
      problems.push(
        `在这个 Cloudflare 账号里找不到 ${host} 所在且已启用的 Zone：先添加域名并等它启用，或给令牌加上该 Zone 的 Zone Read`,
      )
      continue
    }
    const types = (await api.recordTypes(zoneId, host)).filter((type) =>
      ADDRESS_RECORDS.includes(type),
    )
    if (types.length)
      problems.push(
        `域名 ${host} 已有普通 DNS 记录（${[...new Set(types)].join('、')}），继续部署会覆盖它，已停止。确认不再需要后先删掉该记录`,
      )
    else cover(zoneId, host)
  }
  const extra = async (name) =>
    (await api.serviceDomains(name))
      .map((item) => item.hostname)
      .filter((host) => !target.domains.includes(host))
  for (const host of await extra(front.name))
    problems.push(
      `域名 ${host} 现在归前置，但目标提交的域名配置里没有它，发布后它会留在旧版本上或失去归属：换一个声明了它的提交；确实不再使用时先在 Cloudflare 控制台解除绑定`,
    )
  if (structure === 'front')
    for (const host of await extra(main.name))
      problems.push(
        `主 Worker 另有域名 ${host}，不在本次配置里：更新后访客会绕过前置，先加进 ${FRONT_CONFIG} 或解除绑定`,
      )
  for (const [zoneId, hosts] of zones)
    for (const { pattern, script } of await api.zoneRoutes(zoneId)) {
      if (!script || script === serving) continue
      if (structure === 'front' && script === main.name) {
        problems.push(
          `路由 ${routeText(pattern)} 直接指向主 Worker：更新后访客会绕过前置，先处理它`,
        )
        continue
      }
      const covered = hosts.filter((host) => routeCovers(pattern, host))
      if (covered.length)
        problems.push(
          `路由 ${routeText(pattern)} 与 ${covered.join('、')} 相交，指向的不是 ${serving}。路由优先于自定义域名，脚本无法确定哪些请求会被它截走，所以停止。这条路由可能属于别的项目：先弄清它的用途，再调整它的范围或本项目的域名`,
        )
    }
  if (problems.length) throw new ReleaseBlocked(problems)
  return domains
}

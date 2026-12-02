import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import {
  normalizeSiteHost,
  parseJsonc,
  parsePlausibleSites,
  resolvePlausibleSite,
} from '../../production/check-wrangler-envs.mjs'
import { notApplicable, STATUS } from '../lib/steps.mjs'

/**
 * add-growth-autoprovision 任务 3.4（design 决策 7）：为每个生产访问域名确保存在 pvuv.ai site，取得公开 site id。
 *
 * - 计划模式只调用 `GET /v1/sites/lookup`；`--apply` 对缺失的域名调用 `POST /v1/sites`，再 lookup 取 id。
 *   POST 的响应形状未实测（任务 3.1），不依赖其中 id 的字段名；`created` 只用于展示。
 * - site id 与已提交配置不一致时在 actions 中输出应写入的值；`--write-config` 时只改写
 *   apps/web/wrangler.jsonc 的 env.production.vars.PVUV_SITE(S) 与 template.config.ts 的 analytics.pvuvSite(s)，只写公开 id。
 * - HTTP 错误只保留状态码与服务商错误码（`error` 字段），不回显响应体；令牌只放在 Authorization 头。
 *
 * 接口核对自 https://api.pvuv.ai/docs/api.md（2026-12-02，页面未标注版本），lookup 与 401 的形状见 pvuv.fixtures.json。
 */

export const PVUV_KEYCHAIN = 'pvuv-provision-token'
export const PVUV_TOKEN_ENV = 'PVUV_PROVISION_TOKEN'
export const PVUV_API = 'https://api.pvuv.ai'
const WRANGLER = 'apps/web/wrangler.jsonc'
const TEMPLATE_CONFIG = 'template.config.ts'
const TIMEOUT_MS = 20_000
/** 写进已跟踪文件的值必须是普通的公开 id，不含引号、逗号或等号 */
const SITE_ID = /^[A-Za-z0-9_-]{1,64}$/
/** 服务商错误码只保留短的标识符形式，其余丢弃，避免把响应正文带进输出 */
const ERROR_CODE = /^[\w .:-]{1,64}$/
const TOKEN_HOW = `在 pvuv 后台生成「全站点」范围、用途含 create sites 的令牌，存入钥匙串条目 ${PVUV_KEYCHAIN}（或设置环境变量 ${PVUV_TOKEN_ENV}）`

export class PvuvApiError extends Error {
  constructor({ action, status, code, reason }) {
    let message = status ? `pvuv ${action}失败：HTTP ${status}` : `pvuv ${action}失败：${reason}`
    if (code) message += `，服务商错误码 ${code}`
    super(message)
    this.name = 'PvuvApiError'
    this.status = status
    this.code = code
  }
}

function errorCode(data) {
  const code = data && typeof data === 'object' ? (data.error ?? data.code) : undefined
  return typeof code === 'string' && ERROR_CODE.test(code) ? code : undefined
}

/** 网络错误只取错误码或类型名（如 ECONNREFUSED、TimeoutError），不取 message。 */
function networkReason(error) {
  const code = error?.cause?.code ?? error?.code ?? error?.name
  return typeof code === 'string' && ERROR_CODE.test(code) ? code : '网络错误'
}

/** 从 lookup 结果中取与该域名对应的 site：优先 domains 含该域名（规范化后比较），只有一个时直接用。 */
function pickSite(host, sites) {
  const list = Array.isArray(sites) ? sites : []
  const matched = list.filter(
    (site) =>
      Array.isArray(site?.domains) &&
      site.domains.some((domain) => normalizeSiteHost(String(domain)) === host),
  )
  const candidates = matched.length > 0 ? matched : list.length === 1 ? list : []
  if (candidates.length > 1)
    throw new PvuvApiError({ action: '查询', reason: `${host} 对应多个 site，请在 pvuv 后台确认` })
  const id = candidates[0]?.site_id
  if (id === undefined) return undefined
  if (typeof id !== 'string' || !SITE_ID.test(id))
    throw new PvuvApiError({ action: '查询', reason: `${host} 的 site_id 格式异常` })
  return id
}

/**
 * pvuv API 客户端。`fetch` 可注入；令牌只出现在请求头中。
 * @returns {{ lookup(host: string): Promise<{ siteId?: string, registeredElsewhere: boolean }>, create(input: { domain: string, name: string, timezone: string }): Promise<{ created?: boolean }> }}
 */
export function createPvuvClient({ fetch, token }) {
  async function request(action, method, path, body) {
    let response
    try {
      response = await fetch(`${PVUV_API}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/json',
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
    } catch (error) {
      throw new PvuvApiError({ action, reason: networkReason(error) })
    }
    let data
    try {
      data = await response.json()
    } catch {
      data = undefined
    }
    if (!response.ok)
      throw new PvuvApiError({ action, status: response.status, code: errorCode(data) })
    return data
  }

  return {
    async lookup(host) {
      const data = await request(
        '查询',
        'GET',
        `/v1/sites/lookup?domain=${encodeURIComponent(host)}`,
      )
      return {
        siteId: pickSite(host, data?.sites),
        registeredElsewhere: data?.registered_elsewhere === true,
      }
    },
    async create({ domain, name, timezone }) {
      const data = await request('建站', 'POST', '/v1/sites', { domain, name, timezone })
      return { created: typeof data?.created === 'boolean' ? data.created : undefined }
    },
  }
}

/** 单站写 PVUV_SITE，多站写 PVUV_SITES 映射（另一个置空，未登记的域名不统计）。 */
export function desiredConfig(hosts, sites) {
  if (hosts.length === 1) return { PVUV_SITE: sites[hosts[0]], PVUV_SITES: '' }
  return { PVUV_SITE: '', PVUV_SITES: hosts.map((host) => `${host}=${sites[host]}`).join(',') }
}

/** 已提交的配置是否让每个访问域名都解析到 pvuv 返回的 site id（与运行时同一规则）。 */
export function configResolves({ site = '', sites = {} }, hosts, ids) {
  return hosts.every((host) => resolvePlausibleSite(sites, site.trim(), host) === ids[host])
}

/** template.config.ts 中 analytics.pvuvSite / pvuvSites 的当前值（未写时为空串）。 */
export function readTemplatePvuv(text) {
  const value = (key) => new RegExp(`\\b${key}\\s*:\\s*(['"])([^'"]*)\\1`).exec(text)?.[2] ?? ''
  return { site: value('pvuvSite'), sites: value('pvuvSites') }
}

/** 找到从 open（`{` 的位置）开始的对象结尾，跳过字符串与注释。 */
function objectEnd(text, open) {
  let depth = 0
  for (let i = open; i < text.length; i += 1) {
    const char = text[i]
    if (char === '"') {
      for (i += 1; i < text.length && text[i] !== '"'; i += 1) if (text[i] === '\\') i += 1
    } else if (char === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i += 1
    } else if (char === '/' && text[i + 1] === '*') {
      i = text.indexOf('*/', i + 2) + 1
    } else if (char === '{') depth += 1
    else if (char === '}') {
      depth -= 1
      if (depth === 0) return i
    }
  }
  throw new Error('对象没有闭合')
}

/**
 * 改写 wrangler.jsonc 中 env.production.vars 的 PVUV_SITE / PVUV_SITES：文本替换，保留注释与其他内容
 * （沿用 create-project.mjs 修改 wrangler 文件的方式）。键不存在时插在 vars 开头。改写后解析核对，
 * 除这两个键外整个配置必须保持不变。
 */
export function writeWranglerPvuv(text, values) {
  const env = /"env"\s*:\s*\{/.exec(text)
  const production = env && /"production"\s*:\s*\{/g
  if (production) production.lastIndex = env.index
  const block = production?.exec(text)
  if (!block) throw new Error(`${WRANGLER} 中没有 env.production`)
  const blockEnd = objectEnd(text, block.index + block[0].length - 1)
  const varsPattern = /"vars"\s*:\s*\{/g
  varsPattern.lastIndex = block.index
  const vars = varsPattern.exec(text)
  if (!vars || vars.index > blockEnd) throw new Error(`${WRANGLER} 的 env.production 中没有 vars`)
  const open = vars.index + vars[0].length - 1
  let body = text.slice(open + 1, objectEnd(text, open))
  const indent = /\n([ \t]+)\S/.exec(body)?.[1] ?? '        '
  const insert = []
  for (const [key, value] of Object.entries(values)) {
    const pattern = new RegExp(`("${key}"\\s*:\\s*")[^"]*"`)
    if (pattern.test(body)) body = body.replace(pattern, `$1${value}"`)
    else insert.push(`\n${indent}"${key}": "${value}",`)
  }
  const next = `${text.slice(0, open + 1)}${insert.join('')}${body}${text.slice(objectEnd(text, open))}`
  const before = parseJsonc(text)
  const after = parseJsonc(next)
  const expected = structuredClone(before)
  Object.assign(expected.env.production.vars, values)
  // 键的顺序不影响含义：插入的键在 vars 开头
  if (!isDeepStrictEqual(after, expected)) throw new Error(`${WRANGLER} 改写后与预期不一致，未写入`)
  return next
}

/**
 * 改写 template.config.ts 的 analytics.pvuvSite / pvuvSites（selfhost 预渲染读取）：已有的键替换值；
 * 没有 analytics 段时在配置末尾插入展开写法的一段，有则插在该段开头。改写后读回核对。
 */
export function writeTemplatePvuv(text, { pvuvSite, pvuvSites }) {
  let next = text
  const values = { pvuvSite, pvuvSites }
  const missing = []
  for (const [key, value] of Object.entries(values)) {
    const pattern = new RegExp(`(\\b${key}\\s*:\\s*)(['"])[^'"]*\\2`)
    if (pattern.test(next)) next = next.replace(pattern, `$1'${value}'`)
    else missing.push([key, value])
  }
  if (missing.length > 0) {
    const analytics = /^( {2})analytics\s*:\s*\{([ \t]*\n)?/m.exec(next)
    if (analytics) {
      const at = analytics.index + analytics[0].length
      const lines = analytics[2] !== undefined
      const indent = lines ? (/^([ \t]*)\S/.exec(next.slice(at))?.[1] ?? '    ') : ''
      const entries = missing.map(([key, value]) =>
        lines ? `${indent}${key}: '${value}',\n` : ` ${key}: '${value}',`,
      )
      next = `${next.slice(0, at)}${entries.join('')}${next.slice(at)}`
    } else {
      const end = /\n\}\)\s*;?\s*$/.exec(next)
      if (!end) throw new Error(`${TEMPLATE_CONFIG} 末尾不是 defineTemplateConfig({ … })，未写入`)
      const entries = missing.map(([key, value]) => `    ${key}: '${value}',\n`).join('')
      next = `${next.slice(0, end.index)}\n  analytics: {\n${entries}  },${next.slice(end.index)}`
    }
  }
  const back = readTemplatePvuv(next)
  if (back.site !== pvuvSite || back.sites !== pvuvSites)
    throw new Error(`${TEMPLATE_CONFIG} 改写后读回不一致，未写入`)
  return next
}

function failure(error) {
  if (!(error instanceof PvuvApiError)) throw error
  if (error.code && /limit|quota|max|too.?many/i.test(error.code))
    return {
      status: STATUS.failed,
      summary: `已达到 pvuv 账号的站点上限（每个账号最多 100 个）：${error.message}`,
    }
  if (error.status === 401)
    return { status: STATUS.failed, summary: `令牌无效（HTTP 401）：${error.message}` }
  if (error.status === 403)
    return {
      status: STATUS.blocked,
      summary: '令牌范围不足：需要全站点、可建站的令牌（HTTP 403）',
      missing: [{ item: PVUV_KEYCHAIN, how: TOKEN_HOW }],
    }
  return { status: STATUS.failed, summary: error.message }
}

function describeConfig({ PVUV_SITE, PVUV_SITES }) {
  return PVUV_SITES
    ? `PVUV_SITES="${PVUV_SITES}"、PVUV_SITE=""`
    : `PVUV_SITE="${PVUV_SITE}"、PVUV_SITES=""`
}

export const pvuvStep = {
  id: 'pvuv',
  label: 'pvuv 站点',
  scope: 'production',
  async run(ctx) {
    if (ctx.targets.analytics?.enabled === false)
      return notApplicable('template.config.ts 的 features.analytics 为 false，页面不加载 pvuv')
    const target = ctx.targets.environments.production
    const hosts = target?.hosts ?? []
    if (hosts.length === 0)
      return {
        status: STATUS.blocked,
        summary: '没有生产访问域名',
        missing: [
          {
            item: `${WRANGLER} env.production.vars.APP_URL`,
            how: '填写生产站点地址（多站时配置 PLAUSIBLE_SITES）；selfhost 用 --app-url 传入',
          },
        ],
      }
    const token = await ctx.keychain.read(PVUV_KEYCHAIN, { envVar: PVUV_TOKEN_ENV })
    if (!token.ok)
      return {
        status: STATUS.blocked,
        summary: '缺少凭据',
        missing: [{ item: PVUV_KEYCHAIN, how: `${token.message}。${TOKEN_HOW}` }],
      }
    ctx.redact.add(token.value)
    const client = createPvuvClient({ fetch: ctx.fetch, token: token.value })
    const ids = {}
    const actions = []
    const manifest = () => ({ pvuv: { sites: { ...ids }, keychain: PVUV_KEYCHAIN } })
    let changed = false
    try {
      const absent = []
      for (const host of hosts) {
        const found = await client.lookup(host)
        if (found.siteId) ids[host] = found.siteId
        else if (found.registeredElsewhere)
          return {
            status: STATUS.blocked,
            summary: `域名 ${host} 已被其他 pvuv 账号登记`,
            missing: [{ item: `pvuv 站点 ${host}`, how: '在 pvuv 后台确认域名归属后重试' }],
            manifest: manifest(),
          }
        else absent.push(host)
      }
      for (const host of absent) {
        if (!ctx.options.apply) {
          actions.push(
            `在 pvuv 新建站点 ${host}（名称 ${ctx.project}，时区 ${ctx.options.timezone}）`,
          )
          continue
        }
        const { created } = await client.create({
          domain: host,
          name: ctx.project,
          timezone: ctx.options.timezone,
        })
        const found = await client.lookup(host)
        if (!found.siteId)
          return {
            status: STATUS.failed,
            summary: `已调用建站，但 lookup 仍查不到 ${host} 的 site`,
            actions,
            manifest: manifest(),
          }
        ids[host] = found.siteId
        changed = true
        actions.push(
          `${created === false ? 'pvuv 返回已有站点' : '已新建 pvuv 站点'} ${host}（${found.siteId}）`,
        )
      }
      if (absent.length > 0 && !ctx.options.apply)
        return {
          status: STATUS.planned,
          summary: `${absent.length} 个域名还没有 pvuv 站点，加 --apply 新建后再写配置`,
          actions: [...actions, '建站后把 site id 写入配置（加 --write-config 自动写入）'],
          manifest: manifest(),
        }
    } catch (error) {
      return { ...failure(error), actions, manifest: manifest() }
    }

    // 已提交配置：wrangler 的 production vars（Cloudflare 运行时）与 template.config.ts（selfhost 预渲染）
    const desired = desiredConfig(hosts, ids)
    const templatePath = join(ctx.root, TEMPLATE_CONFIG)
    const templateText = readFileSync(templatePath, 'utf8')
    const templateValues = readTemplatePvuv(templateText)
    const committed = target.pvuv ?? {}
    const wranglerOk = configResolves(committed, hosts, ids)
    const templateSites = parsePlausibleSites(templateValues.sites)
    const templateOk =
      !templateSites.error &&
      configResolves({ site: templateValues.site, sites: templateSites.sites }, hosts, ids)
    const summary = hosts.map((host) => `${host}=${ids[host]}`).join('，')
    if (wranglerOk && templateOk)
      return {
        status: changed ? STATUS.done : STATUS.ok,
        summary: `${summary}；配置一致`,
        actions,
        manifest: manifest(),
      }
    const where = [
      ...(wranglerOk ? [] : [`${WRANGLER} env.production.vars`]),
      ...(templateOk ? [] : [`${TEMPLATE_CONFIG} analytics.pvuvSite(s)`]),
    ].join('、')
    if (!ctx.options.writeConfig)
      return {
        status: changed ? STATUS.done : STATUS.planned,
        summary: `${summary}；已提交的配置与 pvuv 不一致（${where}）`,
        actions: [
          ...actions,
          `把 ${where} 改为 ${describeConfig(desired)}（加 --write-config 自动写入）`,
        ],
        manifest: manifest(),
      }
    for (const id of Object.values(ids))
      if (!SITE_ID.test(id))
        return { status: STATUS.failed, summary: `site id ${id} 格式异常，未写入` }
    try {
      const wranglerPath = join(ctx.root, WRANGLER)
      const wranglerNext = writeWranglerPvuv(readFileSync(wranglerPath, 'utf8'), desired)
      const templateNext = writeTemplatePvuv(templateText, {
        pvuvSite: desired.PVUV_SITE,
        pvuvSites: desired.PVUV_SITES,
      })
      writeFileSync(wranglerPath, wranglerNext)
      writeFileSync(templatePath, templateNext)
    } catch (error) {
      return { status: STATUS.failed, summary: `写配置失败：${error.message}`, actions }
    }
    ctx.log(
      `pvuv：已把公开 site id 写入 ${WRANGLER} 与 ${TEMPLATE_CONFIG}，请提交并重新部署 production`,
    )
    return {
      status: STATUS.done,
      summary: `${summary}；已写入配置，请提交并重新部署`,
      actions: [...actions, `已写入 ${describeConfig(desired)}（${WRANGLER}、${TEMPLATE_CONFIG}）`],
      manifest: manifest(),
    }
  },
}

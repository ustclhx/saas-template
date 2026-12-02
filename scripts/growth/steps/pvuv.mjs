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
import { foreignAppUrlNotice } from '../lib/targets.mjs'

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

/**
 * 应写入的 PVUV_SITES：在已有映射上更新本次的访问域名，其他域名的项原样保留。一律只写映射，单站也写成一项，
 * 不写也不新建 PVUV_SITE：兜底会让所有未登记的访问域名（workers.dev 预览、别名）都计入这个 site。
 * 已有的 PVUV_SITE 由维护者决定是否保留，命令不动它。已有映射格式错误时返回 error。
 */
export function mergedSites(existing, hosts, ids) {
  const parsed = parsePlausibleSites(existing)
  if (parsed.error) return { error: parsed.error }
  const sites = { ...parsed.sites }
  for (const host of hosts) sites[host] = ids[host]
  return {
    value: Object.entries(sites)
      .map(([host, id]) => `${host}=${id}`)
      .join(','),
  }
}

/** 已提交的配置是否让每个访问域名都解析到 pvuv 返回的 site id（与运行时同一规则）。 */
export function configResolves({ site = '', sites = {} }, hosts, ids) {
  return hosts.every((host) => resolvePlausibleSite(sites, site.trim(), host) === ids[host])
}

/**
 * TypeScript 源码的「遮罩」：注释与字符串内容换成空格（换行保留、长度不变），只剩代码结构。
 * 在遮罩上找键与括号，注释或字符串里出现同样的写法不会被当成配置。
 */
function maskSource(text) {
  let out = ''
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i]
    if (char === '/' && (text[i + 1] === '/' || text[i + 1] === '*')) {
      const line = text[i + 1] === '/'
      const found = line ? text.indexOf('\n', i) : text.indexOf('*/', i + 2)
      const stop = found < 0 ? text.length : line ? found : found + 2
      out += text.slice(i, stop).replace(/[^\n]/g, ' ')
      i = stop - 1
    } else if (char === "'" || char === '"' || char === '`') {
      let j = i + 1
      while (j < text.length && text[j] !== char) j += text[j] === '\\' ? 2 : 1
      out += char + text.slice(i + 1, j).replace(/[^\n]/g, ' ') + (j < text.length ? char : '')
      i = j
    } else out += char
  }
  return out
}

/** template.config.ts 顶层的 analytics 段（两格缩进的 `analytics: {`），返回遮罩文本与括号位置；没有时为 null。 */
function analyticsBlock(text) {
  const masked = maskSource(text)
  const start = /^ {2}analytics\s*:\s*\{/m.exec(masked)
  if (!start) return null
  const open = start.index + start[0].length - 1
  let depth = 0
  for (let i = open; i < masked.length; i += 1) {
    if (masked[i] === '{') depth += 1
    else if (masked[i] === '}' && --depth === 0) return { masked, open, close: i }
  }
  throw new Error(`${TEMPLATE_CONFIG} 的 analytics 段没有闭合`)
}

/** analytics 段内某个键的字符串值位置（引号之间），只认代码里的键，不认注释与字符串中的同名写法。 */
function findTemplateKey(text, key) {
  const block = analyticsBlock(text)
  if (!block) return null
  const pattern = new RegExp(`(?:^|[\\s{,])${key}\\s*:\\s*(['"])`, 'g')
  pattern.lastIndex = block.open + 1
  const match = pattern.exec(block.masked)
  if (!match || match.index >= block.close) return null
  const from = match.index + match[0].length
  return { from, to: text.indexOf(match[1], from) }
}

/** template.config.ts 中 analytics.pvuvSite / pvuvSites 的当前值（未写时为空串）。 */
export function readTemplatePvuv(text) {
  const value = (key) => {
    const found = findTemplateKey(text, key)
    return found ? text.slice(found.from, found.to) : ''
  }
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
 * 改写 template.config.ts 的 analytics.pvuvSite / pvuvSites（selfhost 预渲染读取），只改传入的键，且只在顶层 analytics 段内：
 * 已有的键替换值；没有 analytics 段时在配置末尾插入展开写法的一段，有则插在该段开头。改写后读回核对，未传入的键保持不变。
 */
export function writeTemplatePvuv(text, values) {
  let next = text
  const missing = []
  for (const [key, value] of Object.entries(values)) {
    const found = findTemplateKey(next, key)
    if (found) next = `${next.slice(0, found.from)}${value}${next.slice(found.to)}`
    else missing.push([key, value])
  }
  if (missing.length > 0) {
    const block = analyticsBlock(next)
    if (block) {
      const at = block.open + 1
      const lines = /^[ \t]*\n/.test(next.slice(at))
      const after = lines ? next.indexOf('\n', at) + 1 : at
      const indent = lines ? (/^([ \t]*)\S/.exec(next.slice(after))?.[1] ?? '    ') : ''
      const entries = missing.map(([key, value]) =>
        lines ? `${indent}${key}: '${value}',\n` : ` ${key}: '${value}',`,
      )
      next = `${next.slice(0, after)}${entries.join('')}${next.slice(after)}`
    } else {
      const end = /\n\}\)\s*;?\s*$/.exec(next)
      if (!end) throw new Error(`${TEMPLATE_CONFIG} 末尾不是 defineTemplateConfig({ … })，未写入`)
      const entries = missing.map(([key, value]) => `    ${key}: '${value}',\n`).join('')
      next = `${next.slice(0, end.index)}\n  analytics: {\n${entries}  },${next.slice(end.index)}`
    }
  }
  const before = readTemplatePvuv(text)
  const back = readTemplatePvuv(next)
  const expected = {
    site: values.pvuvSite ?? before.site,
    sites: values.pvuvSites ?? before.sites,
  }
  if (back.site !== expected.site || back.sites !== expected.sites)
    throw new Error(`${TEMPLATE_CONFIG} 改写后读回不一致，未写入`)
  // 只允许 analytics 段内的变化：段外文本（含注释与示例）必须原样保留
  const outside = (source) => {
    const block = analyticsBlock(source)
    return block ? source.slice(0, block.open) + source.slice(block.close) : source
  }
  if (analyticsBlock(text) && outside(text) !== outside(next))
    throw new Error(`${TEMPLATE_CONFIG} 改写触及了 analytics 段之外的内容，未写入`)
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
    // --app-url 指向别的项目：本仓库的配置不是那个项目的配置，--write-config 不适用，不建站也不写文件
    const foreign = foreignAppUrlNotice(target)
    if (foreign && ctx.options.writeConfig)
      return {
        status: STATUS.blocked,
        summary: '--app-url 指向别的项目，--write-config 不适用，未写任何文件',
        missing: [
          {
            item: '--write-config',
            how: `${foreign}。去掉 --write-config 重新运行，或在那个项目的仓库中运行`,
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
          summary: foreign
            ? `${absent.length} 个域名还没有 pvuv 站点，加 --apply 新建`
            : `${absent.length} 个域名还没有 pvuv 站点，加 --apply 新建后再写配置`,
          actions: [
            ...actions,
            foreign ?? '建站后把 site id 写入配置（加 --apply --write-config 自动写入）',
          ],
          manifest: manifest(),
        }
    } catch (error) {
      return { ...failure(error), actions, manifest: manifest() }
    }

    const summary = hosts.map((host) => `${host}=${ids[host]}`).join('，')
    // 别的项目的 site id 不与本仓库配置比较，也不建议写入本仓库
    if (foreign)
      return {
        status: changed ? STATUS.done : STATUS.ok,
        summary: `${summary}；--app-url 指向别的项目，不与本仓库配置比较`,
        actions: [...actions, foreign],
        manifest: manifest(),
      }

    // 已提交配置：wrangler 的 production vars（Cloudflare 运行时）与 template.config.ts（selfhost 预渲染），各自核对
    const wranglerPath = join(ctx.root, WRANGLER)
    const templatePath = join(ctx.root, TEMPLATE_CONFIG)
    const wranglerText = readFileSync(wranglerPath, 'utf8')
    const templateText = readFileSync(templatePath, 'utf8')
    const wranglerVars = parseJsonc(wranglerText).env?.production?.vars ?? {}
    const templateValues = readTemplatePvuv(templateText)
    const files = [
      {
        kind: 'wrangler',
        label: `${WRANGLER} env.production.vars`,
        key: 'PVUV_SITES',
        fallbackKey: 'PVUV_SITE',
        site: wranglerVars.PVUV_SITE ?? '',
        sites: wranglerVars.PVUV_SITES ?? '',
      },
      {
        kind: 'template',
        label: `${TEMPLATE_CONFIG} analytics`,
        key: 'pvuvSites',
        fallbackKey: 'pvuvSite',
        site: templateValues.site,
        sites: templateValues.sites,
      },
    ]
    const pending = []
    const conflicts = []
    for (const file of files) {
      const parsed = parsePlausibleSites(file.sites)
      if (!parsed.error && configResolves({ site: file.site, sites: parsed.sites }, hosts, ids))
        continue
      const merged = mergedSites(file.sites, hosts, ids)
      if (merged.error) {
        conflicts.push(`${file.label}.${file.key} 格式错误（${merged.error}），请先手工修正`)
        continue
      }
      pending.push({ ...file, value: merged.value })
    }
    if (conflicts.length > 0)
      return {
        status: STATUS.blocked,
        summary: `${summary}；已提交的 pvuv 配置无法解析`,
        actions,
        missing: conflicts.map((how) => ({ item: 'pvuv 配置', how })),
        manifest: manifest(),
      }
    if (pending.length === 0)
      return {
        status: changed ? STATUS.done : STATUS.ok,
        summary: `${summary}；配置一致`,
        actions,
        manifest: manifest(),
      }
    const describe = (file) =>
      `${file.label}.${file.key} = "${file.value}"${file.site ? `（保留已有 ${file.fallbackKey}="${file.site}"）` : ''}`
    // 写已跟踪文件也算写入：只有 --apply 与 --write-config 同时给出时才写，其余情况只列出将写入的内容
    if (!ctx.options.apply || !ctx.options.writeConfig) {
      const hint = ctx.options.writeConfig
        ? '计划模式不写文件，加 --apply 后写入'
        : '加 --apply --write-config 自动写入'
      return {
        status: changed ? STATUS.done : STATUS.planned,
        summary: `${summary}；已提交的配置与 pvuv 不一致`,
        actions: [...actions, ...pending.map((file) => `将写入 ${describe(file)}`), hint],
        manifest: manifest(),
      }
    }
    // site id 已在 lookup 时按 SITE_ID 校验，写入的只有公开 id 与规范化后的域名
    try {
      const next = {}
      for (const file of pending)
        next[file.kind] =
          file.kind === 'wrangler'
            ? writeWranglerPvuv(wranglerText, { PVUV_SITES: file.value })
            : writeTemplatePvuv(templateText, { pvuvSites: file.value })
      if (next.wrangler) writeFileSync(wranglerPath, next.wrangler)
      if (next.template) writeFileSync(templatePath, next.template)
    } catch (error) {
      return { status: STATUS.failed, summary: `写配置失败：${error.message}`, actions }
    }
    ctx.log(
      `pvuv：已把公开 site id 写入 ${pending.map((file) => (file.kind === 'wrangler' ? WRANGLER : TEMPLATE_CONFIG)).join('、')}，请提交并重新部署 production`,
    )
    return {
      status: STATUS.done,
      summary: `${summary}；已写入配置，请提交并重新部署`,
      actions: [...actions, ...pending.map((file) => `已写入 ${describe(file)}`)],
      manifest: manifest(),
    }
  },
}

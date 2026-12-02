import { STATUS, worstStatus } from '../lib/steps.mjs'
import { addVerificationRecord, dnsUnavailable, inactiveZone } from './cloudflare-dns.mjs'

/**
 * add-growth-autoprovision 任务 4.4（design 决策 8）：Bing Webmaster，走 JSON API。
 *
 * 只作用于 production。已验证（IsVerified）的站点只用 GetFeeds 核对站点地图，缺少时 SubmitFeed；
 * 新站依次 AddSite → GetUserSites 读取 DnsVerificationCode → Cloudflare 新增 CNAME <DnsVerificationCode> → verify.bing.com
 * （只新增、不开代理）→ DoH 可见 → VerifySite → SubmitFeed。VerifySite 返回 false 时报 failed、保留 CNAME，
 * 并给出「从 GSC 导入」的浏览器兜底。JSON 端点返回 404 时报 blocked；401 / 403 报 failed（key 无效）。
 *
 * key 在 URL 查询参数里（apikey=），所以错误信息只保留方法名与状态码，任何 URL 都不进入输出。
 * 验证码原值（AuthenticationCode / DnsVerificationCode）先登记到 redact 再使用。
 *
 * 出处（2026-12-02 核对）：
 * - 认证与 API key：https://learn.microsoft.com/en-us/bingwebmaster/getting-access
 * - 协议（SOAP/POX 2026-08-31 退役；JSON 端点经任务 4.1 实测仍可用）：https://learn.microsoft.com/en-us/bingwebmaster/api-protocols
 * - 方法（AddSite、VerifySite、SubmitFeed、GetUserSites、GetFeeds）：
 *   https://learn.microsoft.com/en-us/dotnet/api/microsoft.bing.webmaster.api.interfaces.iwebmasterapi?view=bing-webmaster-dotnet
 */

export const BING_KEY_ITEM = 'bing-webmaster-api-key'
export const BING_KEY_ENV = 'BING_WEBMASTER_API_KEY'
const BING_BASE = 'https://ssl.bing.com/webmaster/api.svc/json'
export const BING_CNAME_TARGET = 'verify.bing.com'
const GSC_IMPORT_FALLBACK =
  '兜底：主人登录 Bing Webmaster（https://www.bing.com/webmasters），用「从 GSC 导入」导入该站点（导入后自动验证，可用 ego lite 浏览器操作），然后重新运行本命令补交站点地图'

export class BingApiError extends Error {
  constructor(method, { status, code, reason } = {}) {
    let message = `Bing ${method} 失败`
    if (status) message += `：HTTP ${status}`
    if (code !== undefined) message += `，错误码 ${code}`
    if (reason) message += `（${reason}）`
    super(message)
    this.name = 'BingApiError'
    this.method = method
    this.status = status
  }
}

/** JSON API 客户端。key 只出现在请求 URL 中；错误不带 URL、响应体或 Message 文本。 */
export function createBingApi({ key, fetch }) {
  async function call(method, { query = {}, body } = {}) {
    const params = new URLSearchParams({ ...query, apikey: key })
    let response
    try {
      response = await fetch(`${BING_BASE}/${method}?${params}`, {
        method: body ? 'POST' : 'GET',
        headers: body ? { 'content-type': 'application/json; charset=utf-8' } : {},
        body: body ? JSON.stringify(body) : undefined,
        // key 在 URL 里：不跟随重定向，避免被带到别的地址
        redirect: 'error',
      })
    } catch (error) {
      // fetch 的错误消息可能带出请求 URL（含 key），只保留错误类别
      throw new BingApiError(method, {
        reason: `网络错误 ${error?.cause?.code ?? error?.name ?? 'unknown'}`,
      })
    }
    let payload = null
    try {
      const text = await response.text()
      payload = text ? JSON.parse(text) : null
    } catch {}
    if (!response.ok) {
      const code = payload?.ErrorCode
      throw new BingApiError(method, {
        status: response.status,
        code: typeof code === 'number' || typeof code === 'string' ? code : undefined,
      })
    }
    return payload?.d
  }
  return {
    getUserSites: async () => (await call('GetUserSites')) ?? [],
    getFeeds: async (siteUrl) => (await call('GetFeeds', { query: { siteUrl } })) ?? [],
    addSite: (siteUrl) => call('AddSite', { body: { siteUrl } }),
    verifySite: async (siteUrl) => (await call('VerifySite', { body: { siteUrl } })) === true,
    submitFeed: (siteUrl, feedUrl) => call('SubmitFeed', { body: { siteUrl, feedUrl } }),
  }
}

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** DnsVerificationCode 必须是 `<32 位十六进制>.<访问域名>`，并以 zone 名结尾（等于 zone 名或其子域名）。 */
export function verificationNameValid(code, host, zoneName) {
  const name = String(code ?? '').toLowerCase()
  const zone = String(zoneName ?? '').toLowerCase()
  if (!new RegExp(`^[0-9a-f]{32}\\.${escapeRegExp(host.toLowerCase())}$`).test(name)) return false
  return Boolean(zone) && name.endsWith(`.${zone}`)
}

export const bingSiteUrl = (host) => `https://${host}/`
const feedUrl = (host) => `https://${host}/sitemap.xml`
const sameUrl = (a, b) =>
  String(a ?? '')
    .toLowerCase()
    .replace(/\/+$/, '') ===
  String(b ?? '')
    .toLowerCase()
    .replace(/\/+$/, '')

/** 读到的每个站点的验证码都登记到 redact，之后的任何输出都不会带出原值。 */
function rememberCodes(ctx, sites) {
  for (const site of sites) {
    // 原值与小写形式都登记（写 DNS 时记录名统一用小写）
    for (const code of [site?.AuthenticationCode, site?.DnsVerificationCode])
      if (code) {
        ctx.redact.add(String(code))
        ctx.redact.add(String(code).toLowerCase())
      }
  }
  return sites
}

const findSite = (sites, host) => sites.find((site) => sameUrl(site?.Url, bingSiteUrl(host)))

/** 已验证站点：核对站点地图。 */
async function syncFeeds(ctx, bing, host) {
  const siteUrl = bingSiteUrl(host)
  const feeds = await bing.getFeeds(siteUrl)
  if (feeds.some((feed) => sameUrl(feed?.Url, feedUrl(host))))
    return { status: STATUS.ok, summary: `${host} 已验证，站点地图已提交`, site: siteUrl }
  if (!ctx.options.apply)
    return {
      status: STATUS.planned,
      summary: `${host} 已验证，缺站点地图`,
      actions: [`SubmitFeed ${feedUrl(host)}`],
      site: siteUrl,
    }
  await bing.submitFeed(siteUrl, feedUrl(host))
  return {
    status: STATUS.done,
    summary: `${host} 已验证，已提交站点地图`,
    actions: [`已提交站点地图 ${feedUrl(host)}`],
    site: siteUrl,
  }
}

/** 新站或未验证站点：AddSite（新站）→ CNAME → DoH → VerifySite → SubmitFeed。 */
async function verifyNewSite(ctx, bing, host, existing) {
  const siteUrl = bingSiteUrl(host)
  if (!ctx.cloudflareDns) return { ...dnsUnavailable(ctx, host), actions: [GSC_IMPORT_FALLBACK] }
  const zone = await ctx.cloudflareDns.findZone(host)
  if (!zone)
    return {
      status: STATUS.blocked,
      summary: `${host} 的 DNS 不在 Cloudflare`,
      missing: [{ item: `${host} 的 Bing 验证`, how: GSC_IMPORT_FALLBACK }],
    }
  const inactive = inactiveZone(zone, host)
  if (inactive) return { ...inactive, actions: [GSC_IMPORT_FALLBACK] }
  const plan = [
    ...(existing ? [] : [`AddSite ${siteUrl}`]),
    `在 Cloudflare zone ${zone.name} 新增 CNAME（DnsVerificationCode）→ ${BING_CNAME_TARGET}，不开代理，保留不删`,
    `VerifySite ${siteUrl}`,
    `SubmitFeed ${feedUrl(host)}`,
  ]
  if (!ctx.options.apply)
    return {
      status: STATUS.planned,
      summary: existing ? `${host} 已添加但未验证` : `${host} 尚未添加`,
      actions: plan,
    }

  const actions = []
  if (!existing) {
    await bing.addSite(siteUrl)
    actions.push(`已 AddSite ${siteUrl}`)
  }
  const site = findSite(rememberCodes(ctx, await bing.getUserSites()), host)
  const code = site?.DnsVerificationCode ? String(site.DnsVerificationCode).toLowerCase() : ''
  if (!code)
    return {
      status: STATUS.failed,
      summary: `${host}：GetUserSites 没有返回 DnsVerificationCode`,
      actions: [...actions, GSC_IMPORT_FALLBACK],
    }
  // 记录名来自第三方响应：只接受 <32 位十六进制>.<访问域名>，且必须落在该 zone 内，否则不写任何记录
  if (!verificationNameValid(code, host, zone.name))
    return {
      status: STATUS.failed,
      summary: `${host}：DnsVerificationCode 的形状不是「32 位十六进制.${host}」，未写 DNS`,
      actions: [...actions, GSC_IMPORT_FALLBACK],
    }
  const record = await addVerificationRecord(ctx, zone, {
    type: 'CNAME',
    name: code,
    value: BING_CNAME_TARGET,
  })
  actions.push(
    record.created
      ? `已在 ${zone.name} 新增 CNAME ${code} → ${BING_CNAME_TARGET}`
      : `${zone.name} 已有 CNAME ${code} → ${BING_CNAME_TARGET}，未重复创建`,
  )
  if (!record.visible)
    return {
      status: STATUS.failed,
      summary: `${host} 的 CNAME 5 分钟内在 DoH 中仍不可见；记录已保留，稍后重新运行`,
      actions,
    }
  if (!(await bing.verifySite(siteUrl)))
    return {
      status: STATUS.failed,
      summary: `${host}：VerifySite 返回 false（CNAME 已保留）`,
      actions: [...actions, GSC_IMPORT_FALLBACK],
    }
  actions.push(`已验证 ${siteUrl}`)
  await bing.submitFeed(siteUrl, feedUrl(host))
  actions.push(`已提交站点地图 ${feedUrl(host)}`)
  return { status: STATUS.done, summary: `${host} 已验证并提交站点地图`, actions, site: siteUrl }
}

/** 404 / 401 / 403 作用于整个步骤（端点或 key 的问题），不再逐站重试。 */
function fatal(error) {
  if (!(error instanceof BingApiError)) return undefined
  if (error.status === 404)
    return {
      status: STATUS.blocked,
      summary: `Bing JSON 端点返回 404（${error.method}）：可能已经退役`,
      missing: [
        {
          item: 'Bing Webmaster API',
          how: `查看 https://learn.microsoft.com/en-us/bingwebmaster/ 的新接口并更新本步骤；${GSC_IMPORT_FALLBACK}`,
        },
      ],
    }
  if (error.status === 401 || error.status === 403)
    return {
      status: STATUS.failed,
      summary: `Bing ${error.method} 被拒绝（HTTP ${error.status}）：API key 无效，在 Bing Webmaster 的 Settings → API Access 重新生成并更新钥匙串 ${BING_KEY_ITEM}`,
    }
  return undefined
}

export const bingStep = {
  id: 'bing',
  label: 'Bing Webmaster',
  scope: 'production',
  uses: ['cloudflare-dns'],
  async run(ctx) {
    const hosts = ctx.targets.environments.production?.hosts ?? []
    if (hosts.length === 0)
      return {
        status: STATUS.blocked,
        summary: '没有生产访问域名',
        missing: [
          {
            item: 'apps/web/wrangler.jsonc env.production.vars.APP_URL',
            how: '填写生产站点地址；多站时配置 PLAUSIBLE_SITES；selfhost 用 --app-url',
          },
        ],
      }
    const key = await ctx.keychain.read(BING_KEY_ITEM, { envVar: BING_KEY_ENV })
    if (!key.ok)
      return {
        status: STATUS.blocked,
        summary: '缺少 Bing Webmaster API key',
        missing: [
          {
            item: BING_KEY_ITEM,
            how: `${key.message}。在 Bing Webmaster 的 Settings → API Access 生成`,
          },
        ],
      }
    const bing = (ctx.createBingApi ?? createBingApi)({ key: key.value, fetch: ctx.fetch })
    const parts = []
    try {
      const sites = rememberCodes(ctx, await bing.getUserSites())
      for (const host of hosts) {
        const site = findSite(sites, host)
        try {
          parts.push(
            site?.IsVerified
              ? await syncFeeds(ctx, bing, host)
              : await verifyNewSite(ctx, bing, host, site),
          )
        } catch (error) {
          const stop = fatal(error)
          if (stop) return stop
          parts.push({
            status: STATUS.failed,
            summary: `${host}：${ctx.redact.apply(error.message)}`,
          })
        }
      }
    } catch (error) {
      const stop = fatal(error)
      if (stop) return stop
      return { status: STATUS.failed, summary: ctx.redact.apply(error.message) }
    }
    return {
      status: worstStatus(parts.map((part) => part.status)),
      summary: parts.map((part) => part.summary).join('；'),
      actions: parts.flatMap((part) => part.actions ?? []),
      missing: parts.flatMap((part) => part.missing ?? []),
      // 清单只列已验证的站点
      manifest: {
        bing: { sites: parts.flatMap((part) => part.site ?? []), keychain: BING_KEY_ITEM },
      },
    }
  },
}

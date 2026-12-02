import {
  GOOGLE_REFRESH_ITEM,
  GoogleAuthError,
  getAccessToken,
  readGoogleCredentials,
} from '../google-oauth.mjs'
import { STATUS, worstStatus } from '../lib/steps.mjs'
import { addVerificationRecord, dnsUnavailable, inactiveZone } from './cloudflare-dns.mjs'

/**
 * add-growth-autoprovision 任务 4.3（design 决策 6）：Google Search Console。
 *
 * 只作用于 production。资源名取 `sc-domain:<Cloudflare zone 名>`；同一 zone 下多个访问域名只建一个资源，
 * 各自提交 `https://<访问域名>/sitemap.xml`。主人账号已经是某个覆盖该域名的 sc-domain 资源的 siteOwner 时，
 * 不需要 DNS 凭据，只核对站点地图（任务 7.4）。
 * 新建（--apply）：getToken → TXT（只新增，已有同值时不重复；保留不删）→ DoH 可见 → webResource.insert →
 * sites.add → sitemaps.submit。zone 在 getToken 之前查：Site Verification 的 identifier 就是 zone 名。
 *
 * 出处（2026-12-02 核对）：
 * - getToken：https://developers.google.com/site-verification/v1/webResource/getToken
 *   POST https://www.googleapis.com/siteVerification/v1/token，返回 { method, token }
 * - insert：https://developers.google.com/site-verification/v1/webResource/insert
 *   POST https://www.googleapis.com/siteVerification/v1/webResource?verificationMethod=DNS_TXT
 * - sites.list / sites.add：https://developers.google.com/webmaster-tools/v1/sites/list 、…/sites/add
 *   GET / PUT https://www.googleapis.com/webmasters/v3/sites[/{siteUrl}]，siteEntry[].permissionLevel
 * - sitemaps.list / submit：https://developers.google.com/webmaster-tools/v1/sitemaps/list 、…/sitemaps/submit
 *   GET / PUT https://www.googleapis.com/webmasters/v3/sites/{siteUrl}/sitemaps[/{feedpath}]
 */

const SITE_VERIFICATION = 'https://www.googleapis.com/siteVerification/v1'
const WEBMASTERS = 'https://www.googleapis.com/webmasters/v3'

export class GoogleApiError extends Error {
  constructor(operation, { status, reason } = {}) {
    let message = `Google ${operation} 失败`
    if (status) message += `：HTTP ${status}`
    if (reason) message += `（${reason}）`
    super(message)
    this.name = 'GoogleApiError'
    this.status = status
    this.reason = reason
  }
}

/** Google API 客户端：访问令牌只放在请求头；错误只保留状态码与 Google 的 reason / status 短代码。 */
export function createGoogleApi({ fetch, accessToken }) {
  async function call(operation, method, url, body) {
    let response
    try {
      response = await fetch(url, {
        method,
        headers: {
          authorization: `Bearer ${accessToken}`,
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        // 访问令牌在请求头里：不跟随重定向
        redirect: 'error',
      })
    } catch (error) {
      throw new GoogleApiError(operation, {
        reason: `网络错误 ${error?.cause?.code ?? error?.name ?? 'unknown'}`,
      })
    }
    let payload = null
    try {
      const text = await response.text()
      payload = text ? JSON.parse(text) : null
    } catch {}
    if (!response.ok) {
      const reason = payload?.error?.errors?.[0]?.reason ?? payload?.error?.status
      throw new GoogleApiError(operation, {
        status: response.status,
        reason: typeof reason === 'string' ? reason : undefined,
      })
    }
    return payload ?? {}
  }
  const site = (siteUrl) => `${WEBMASTERS}/sites/${encodeURIComponent(siteUrl)}`
  return {
    async listSites() {
      return (await call('sites.list', 'GET', `${WEBMASTERS}/sites`)).siteEntry ?? []
    },
    async listSitemaps(siteUrl) {
      return (await call('sitemaps.list', 'GET', `${site(siteUrl)}/sitemaps`)).sitemap ?? []
    },
    async getToken(domain) {
      const payload = await call(
        'siteVerification.getToken',
        'POST',
        `${SITE_VERIFICATION}/token`,
        {
          site: { type: 'INET_DOMAIN', identifier: domain },
          verificationMethod: 'DNS_TXT',
        },
      )
      if (!payload.token)
        throw new GoogleApiError('siteVerification.getToken', { reason: '没有返回 token' })
      return payload.token
    },
    insertWebResource(domain) {
      return call(
        'siteVerification.webResource.insert',
        'POST',
        `${SITE_VERIFICATION}/webResource?verificationMethod=DNS_TXT`,
        { site: { type: 'INET_DOMAIN', identifier: domain } },
      )
    },
    addSite(siteUrl) {
      return call('sites.add', 'PUT', site(siteUrl))
    },
    submitSitemap(siteUrl, feedpath) {
      return call(
        'sitemaps.submit',
        'PUT',
        `${site(siteUrl)}/sitemaps/${encodeURIComponent(feedpath)}`,
      )
    },
  }
}

export const sitemapUrl = (host) => `https://${host}/sitemap.xml`
const resourceName = (domain) => `sc-domain:${domain}`

/** 已有资源中覆盖该域名、且主人为 siteOwner 的最长 sc-domain 资源。 */
export function ownedDomainFor(host, siteEntries) {
  return siteEntries
    .filter((entry) => entry.permissionLevel === 'siteOwner')
    .map((entry) => /^sc-domain:(.+)$/.exec(entry.siteUrl ?? '')?.[1]?.toLowerCase())
    .filter((domain) => domain && (host === domain || host.endsWith(`.${domain}`)))
    .sort((a, b) => b.length - a.length)[0]
}

const describe = (error) =>
  error instanceof GoogleApiError || error instanceof GoogleAuthError
    ? error.message
    : `出错：${error?.message ?? error}`

/** 已验证资源：只核对站点地图，缺少的提交（--apply）或列入计划。 */
async function syncSitemaps(ctx, google, domain, hosts) {
  const siteUrl = resourceName(domain)
  const submitted = new Set(
    (await google.listSitemaps(siteUrl)).map((item) => String(item.path ?? '').toLowerCase()),
  )
  const wanted = hosts.map(sitemapUrl)
  const missing = wanted.filter((url) => !submitted.has(url.toLowerCase()))
  const manifest = { resources: [siteUrl], sitemaps: wanted }
  if (missing.length === 0)
    return { status: STATUS.ok, summary: `${siteUrl} 已验证，站点地图已提交`, manifest }
  if (!ctx.options.apply)
    return {
      status: STATUS.planned,
      summary: `${siteUrl} 已验证，缺 ${missing.length} 个站点地图`,
      actions: missing.map((url) => `提交站点地图 ${url} 到 ${siteUrl}`),
      manifest,
    }
  for (const url of missing) await google.submitSitemap(siteUrl, url)
  return {
    status: STATUS.done,
    summary: `${siteUrl} 已验证，已提交 ${missing.length} 个站点地图`,
    actions: missing.map((url) => `已提交站点地图 ${url}`),
    manifest,
  }
}

/** 新建资源：TXT 验证、添加资源、提交站点地图。zone 已查到。 */
async function createResource(ctx, google, zone, hosts) {
  const siteUrl = resourceName(zone.name)
  const plan = [
    `在 Cloudflare zone ${zone.name} 新增 Google 验证 TXT 记录（已有同值时跳过，保留不删）`,
    `验证 ${zone.name}（Site Verification，DNS_TXT）`,
    `添加 Search Console 资源 ${siteUrl}`,
    ...hosts.map((host) => `提交站点地图 ${sitemapUrl(host)}`),
  ]
  if (!ctx.options.apply)
    return { status: STATUS.planned, summary: `${siteUrl} 待验证`, actions: plan }
  const actions = []
  const value = await google.getToken(zone.name)
  const record = await addVerificationRecord(ctx, zone, { type: 'TXT', name: zone.name, value })
  actions.push(
    record.created
      ? `已在 ${zone.name} 新增 TXT 验证记录`
      : `${zone.name} 已有同值 TXT 验证记录，未重复创建`,
  )
  if (!record.visible)
    return {
      status: STATUS.failed,
      summary: `${zone.name} 的 TXT 验证记录 5 分钟内在 DoH 中仍不可见；记录已保留，稍后重新运行`,
      actions,
    }
  await google.insertWebResource(zone.name)
  actions.push(`已验证 ${zone.name}，所有者为当前授权账号`)
  await google.addSite(siteUrl)
  actions.push(`已添加资源 ${siteUrl}`)
  for (const host of hosts) {
    await google.submitSitemap(siteUrl, sitemapUrl(host))
    actions.push(`已提交站点地图 ${sitemapUrl(host)}`)
  }
  return {
    status: STATUS.done,
    summary: `${siteUrl} 已验证并提交站点地图`,
    actions,
    manifest: { resources: [siteUrl], sitemaps: hosts.map(sitemapUrl) },
  }
}

/** DNS 不在 Cloudflare：给出需要手工添加的记录值（getToken 不改变任何状态，计划模式也可调用）。 */
async function manualRecord(google, host) {
  let value
  try {
    value = await google.getToken(host)
  } catch (error) {
    value = `（取得验证值失败：${describe(error)}）`
  }
  return {
    status: STATUS.blocked,
    summary: `${host} 的 DNS 不在 Cloudflare`,
    missing: [
      {
        item: `${host} 的 DNS 验证记录`,
        how: `在该域名的 DNS 服务商手工添加 TXT 记录：名称 ${host}，值 ${value}；添加后在 Search Console 验证 sc-domain:${host} 并提交 ${sitemapUrl(host)}`,
      },
    ],
  }
}

function combine(parts) {
  const manifest = { resources: [], sitemaps: [], keychain: GOOGLE_REFRESH_ITEM }
  for (const part of parts) {
    manifest.resources.push(...(part.manifest?.resources ?? []))
    manifest.sitemaps.push(...(part.manifest?.sitemaps ?? []))
  }
  return {
    status: worstStatus(parts.map((part) => part.status)),
    summary: parts.map((part) => part.summary).join('；'),
    actions: parts.flatMap((part) => part.actions ?? []),
    missing: parts.flatMap((part) => part.missing ?? []),
    manifest: { gsc: manifest },
  }
}

export const gscStep = {
  id: 'gsc',
  label: 'Google Search Console',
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
    const credentials = await readGoogleCredentials(ctx)
    if (!credentials.ok)
      return { status: STATUS.blocked, summary: '缺少 Google 凭据', missing: credentials.missing }
    let accessToken
    try {
      accessToken = await getAccessToken({
        fetch: ctx.fetch,
        client: credentials.client,
        refreshToken: credentials.refreshToken,
        redact: ctx.redact,
      })
    } catch (error) {
      if (error.code === 'invalid_grant')
        return {
          status: STATUS.blocked,
          summary: 'Google 刷新令牌已失效',
          missing: [{ item: GOOGLE_REFRESH_ITEM, how: error.message }],
        }
      return { status: STATUS.failed, summary: ctx.redact.apply(describe(error)) }
    }
    const google = (ctx.createGoogleApi ?? createGoogleApi)({ fetch: ctx.fetch, accessToken })

    let entries
    try {
      entries = await google.listSites()
    } catch (error) {
      return { status: STATUS.failed, summary: ctx.redact.apply(describe(error)) }
    }

    // 按资源分组：已有的 siteOwner 资源直接用；其余按 Cloudflare zone 归并
    const owned = new Map()
    const byZone = new Map()
    const parts = []
    for (const host of hosts) {
      const domain = ownedDomainFor(host, entries)
      if (domain) {
        owned.set(domain, [...(owned.get(domain) ?? []), host])
        continue
      }
      if (!ctx.cloudflareDns) {
        parts.push(dnsUnavailable(ctx, host))
        continue
      }
      let zone
      try {
        zone = await ctx.cloudflareDns.findZone(host)
      } catch (error) {
        parts.push({
          status: STATUS.failed,
          summary: `${host}：${ctx.redact.apply(error.message)}`,
        })
        continue
      }
      if (!zone) {
        parts.push(await manualRecord(google, host))
        continue
      }
      const inactive = inactiveZone(zone, host)
      if (inactive) {
        parts.push(inactive)
        continue
      }
      const group = byZone.get(zone.name) ?? { zone, hosts: [] }
      group.hosts.push(host)
      byZone.set(zone.name, group)
    }
    for (const [domain, domainHosts] of owned) {
      try {
        parts.push(await syncSitemaps(ctx, google, domain, domainHosts))
      } catch (error) {
        parts.push({
          status: STATUS.failed,
          summary: `${resourceName(domain)}：${ctx.redact.apply(describe(error))}`,
        })
      }
    }
    for (const { zone, hosts: zoneHosts } of byZone.values()) {
      try {
        parts.push(await createResource(ctx, google, zone, zoneHosts))
      } catch (error) {
        parts.push({
          status: STATUS.failed,
          summary: `${resourceName(zone.name)}：${ctx.redact.apply(describe(error))}；已新增的 TXT 记录（如有）保留，可重新运行`,
        })
      }
    }
    return combine(parts)
  },
}

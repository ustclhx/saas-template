import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRedactor } from '../lib/redact.mjs'
import { environmentTarget } from '../lib/targets.mjs'
import { run } from '../provision.mjs'

/**
 * 测试夹具（add-growth-autoprovision W4）：假 Cloudflare API、DoH、Google OAuth / API、Bing JSON API。
 * 按官方文档的路径与响应形状模拟；所有请求记入 calls（不含请求头），供断言调用顺序与方法。
 */

export const ZONE_ID = 'a'.repeat(32)
export const OTHER_ZONE_ID = 'b'.repeat(32)

const json = (status, body) =>
  new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })

/**
 * 假 Cloudflare：zones、records 为初始状态；deny 形如 { 'dns:create': 403 }；
 * tokenStatus 为 /user/tokens/verify 返回的 status；dohDelay 为记录创建后 DoH 需要多少次查询才可见。
 */
export function fakeCloudflareDns({
  zones = [{ id: ZONE_ID, name: 'example.com', status: 'active' }],
  records = [],
  deny = {},
  tokenStatus = 'active',
  dohDelay = 0,
  dohNever = false,
  echo = 'secret body echo',
} = {}) {
  const state = { zones: structuredClone(zones), records: structuredClone(records) }
  const calls = []
  const pendingDoh = new Map()
  let sequence = 0

  const fail = (status) =>
    json(status, { success: false, errors: [{ code: 10000, message: echo }], result: null })

  async function cloudflare(url, init) {
    const method = init.method ?? 'GET'
    const body = init.body ? JSON.parse(init.body) : undefined
    calls.push({ service: 'cloudflare', method, path: url.pathname, query: url.search, body })
    const path = url.pathname.replace(/^\/client\/v4/, '')
    if (path === '/user/tokens/verify') {
      if (deny['token:verify']) return fail(deny['token:verify'])
      return json(200, { success: true, errors: [], result: { id: 't', status: tokenStatus } })
    }
    if (path === '/zones') {
      if (deny['zone:list']) return fail(deny['zone:list'])
      const name = url.searchParams.get('name')
      const result = state.zones.filter((zone) => zone.name === name)
      return json(200, {
        success: true,
        result,
        result_info: { page: 1, per_page: 50, count: result.length, total_count: result.length },
      })
    }
    const match = /^\/zones\/([0-9a-f]{32})\/dns_records$/.exec(path)
    if (match && method === 'GET') {
      if (deny['dns:list']) return fail(deny['dns:list'])
      const type = url.searchParams.get('type')
      const name = url.searchParams.get('name.exact')
      const result = state.records.filter(
        (record) =>
          record.zone_id === match[1] &&
          (!type || record.type === type) &&
          (!name || record.name === name),
      )
      return json(200, {
        success: true,
        result,
        result_info: { page: 1, per_page: 100, count: result.length, total_count: result.length },
      })
    }
    if (match && method === 'POST') {
      if (deny['dns:create']) return fail(deny['dns:create'])
      sequence += 1
      const record = { id: `r${sequence}`, zone_id: match[1], ...body }
      state.records.push(record)
      pendingDoh.set(record.id, dohDelay)
      return json(200, { success: true, errors: [], result: record })
    }
    return json(404, { success: false, errors: [{ code: 7003 }] })
  }

  async function doh(url) {
    const name = url.searchParams.get('name')
    const type = url.searchParams.get('type')
    calls.push({ service: 'doh', method: 'GET', name, type })
    const code = { TXT: 16, CNAME: 5 }[type]
    const Answer = dohNever
      ? []
      : state.records
          .filter((record) => record.name === name && record.type === type)
          .filter((record) => {
            const left = pendingDoh.get(record.id) ?? 0
            if (left > 0) {
              pendingDoh.set(record.id, left - 1)
              return false
            }
            return true
          })
          .map((record) => ({
            name,
            type: code,
            TTL: 300,
            data: type === 'CNAME' ? `${record.content}.` : record.content,
          }))
    return json(200, { Status: 0, Answer: Answer.length ? Answer : undefined })
  }

  return {
    state,
    calls,
    handlers: { 'api.cloudflare.com': cloudflare, 'cloudflare-dns.com': doh },
  }
}

/**
 * 假 Google：OAuth 令牌端点与 Site Verification / Search Console API。
 * sites 为 sites.list 的 siteEntry；sitemaps 为 { siteUrl: [path] }；refreshError 让刷新返回该 error。
 */
export function fakeGoogle({
  sites = [],
  sitemaps = {},
  refreshError,
  accessToken = 'ya29.fake-access-token-value',
  verificationToken = 'google-site-verification=fake-verification-value',
  insertStatus = 200,
} = {}) {
  const state = { sites: structuredClone(sites), sitemaps: structuredClone(sitemaps) }
  const calls = []

  async function oauth(_url, init) {
    const form = new URLSearchParams(init.body)
    calls.push({ service: 'google', op: `token:${form.get('grant_type')}` })
    if (form.get('grant_type') === 'refresh_token') {
      if (refreshError)
        return json(400, {
          error: refreshError,
          error_description: `bad ${form.get('refresh_token')}`,
        })
      return json(200, { access_token: accessToken, expires_in: 3599, token_type: 'Bearer' })
    }
    return json(200, {
      access_token: accessToken,
      refresh_token: '1//fake-refresh-token-from-exchange',
      scope:
        form.get('code') === 'partial' ? GOOGLE_SCOPE_SV : `${GOOGLE_SCOPE_SV} ${GOOGLE_SCOPE_WM}`,
      expires_in: 3599,
      token_type: 'Bearer',
    })
  }

  async function api(url, init) {
    const method = init.method ?? 'GET'
    const body = init.body ? JSON.parse(init.body) : undefined
    if (init.headers?.authorization !== `Bearer ${accessToken}`)
      return json(401, { error: { status: 'UNAUTHENTICATED' } })
    const path = decodeURIComponent(url.pathname)
    let op
    let response
    if (path === '/siteVerification/v1/token' && method === 'POST') {
      op = `getToken:${body.site.identifier}`
      response = json(200, { method: 'DNS_TXT', token: verificationToken })
    } else if (path === '/siteVerification/v1/webResource' && method === 'POST') {
      op = `insert:${body.site.identifier}`
      response =
        insertStatus === 200
          ? json(200, { id: `dns://${body.site.identifier}`, owners: ['owner@example.com'] })
          : json(insertStatus, { error: { errors: [{ reason: 'badRequest', message: 'echo' }] } })
    } else if (path === '/webmasters/v3/sites' && method === 'GET') {
      op = 'sites.list'
      response = json(200, state.sites.length ? { siteEntry: state.sites } : {})
    } else {
      const sitemapMatch = /^\/webmasters\/v3\/sites\/(.+)\/sitemaps(?:\/(.+))?$/.exec(path)
      const siteMatch = /^\/webmasters\/v3\/sites\/(.+)$/.exec(path)
      if (sitemapMatch && method === 'GET') {
        op = `sitemaps.list:${sitemapMatch[1]}`
        response = json(200, {
          sitemap: (state.sitemaps[sitemapMatch[1]] ?? []).map((item) => ({ path: item })),
        })
      } else if (sitemapMatch && method === 'PUT') {
        op = `sitemaps.submit:${sitemapMatch[1]}:${sitemapMatch[2]}`
        state.sitemaps[sitemapMatch[1]] = [
          ...(state.sitemaps[sitemapMatch[1]] ?? []),
          sitemapMatch[2],
        ]
        response = new Response(null, { status: 204 })
      } else if (siteMatch && method === 'PUT') {
        op = `sites.add:${siteMatch[1]}`
        state.sites.push({ siteUrl: siteMatch[1], permissionLevel: 'siteOwner' })
        response = new Response(null, { status: 204 })
      } else {
        op = `unknown:${method} ${path}`
        response = json(404, {})
      }
    }
    calls.push({ service: 'google', op })
    return response
  }

  return {
    state,
    calls,
    accessToken,
    verificationToken,
    handlers: { 'oauth2.googleapis.com': oauth, 'www.googleapis.com': api },
  }
}

export const GOOGLE_SCOPE_SV = 'https://www.googleapis.com/auth/siteverification'
export const GOOGLE_SCOPE_WM = 'https://www.googleapis.com/auth/webmasters'

/**
 * 假 Bing JSON API：sites 为 GetUserSites 的 d；feeds 为 { siteUrl: [feedUrl] }；
 * status 让所有请求返回该状态（401 / 403 / 404）；verify 为 VerifySite 的返回值。
 */
export function fakeBing({
  sites = [],
  feeds = {},
  status,
  verify = true,
  code = `${'c0ffee'.repeat(5)}ab`,
} = {}) {
  const state = { sites: structuredClone(sites), feeds: structuredClone(feeds) }
  const calls = []
  async function bing(url, init) {
    const method = url.pathname.split('/').pop()
    const body = init.body ? JSON.parse(init.body) : undefined
    calls.push({
      service: 'bing',
      method,
      http: init.method ?? 'GET',
      key: url.searchParams.get('apikey'),
      body,
    })
    if (status) return json(status, { ErrorCode: 3, Message: `echo ${url}` })
    switch (method) {
      case 'GetUserSites':
        return json(200, { d: state.sites })
      case 'GetFeeds': {
        const siteUrl = url.searchParams.get('siteUrl')
        return json(200, {
          d: (state.feeds[siteUrl] ?? []).map((feed) => ({
            Url: feed,
            Type: 'Sitemap',
            Status: 'Success',
          })),
        })
      }
      case 'AddSite': {
        const host = new URL(body.siteUrl).hostname
        state.sites.push({
          __type: 'Site:#Microsoft.Bing.Webmaster.Api',
          Url: body.siteUrl,
          IsVerified: false,
          AuthenticationCode: code,
          DnsVerificationCode: `${code}.${host}`,
        })
        return json(200, { d: null })
      }
      case 'VerifySite':
        if (verify)
          for (const site of state.sites) if (site.Url === body.siteUrl) site.IsVerified = true
        return json(200, { d: verify })
      case 'SubmitFeed':
        state.feeds[body.siteUrl] = [...(state.feeds[body.siteUrl] ?? []), body.feedUrl]
        return json(200, { d: null })
      default:
        return json(404, {})
    }
  }
  return { state, calls, code, handlers: { 'ssl.bing.com': bing } }
}

/** 把多个假服务按主机名合成一个 fetch；all 记录每个请求的主机与方法。 */
export function combineFetch(...fakes) {
  const handlers = Object.assign({}, ...fakes.map((fake) => fake.handlers))
  const all = []
  async function fetch(input, init = {}) {
    const url = new URL(input)
    all.push({
      host: url.hostname,
      method: init.method ?? 'GET',
      url: String(url),
      redirect: init.redirect,
    })
    const handler = handlers[url.hostname]
    if (!handler) throw new Error(`unexpected host ${url.hostname}`)
    return handler(url, init)
  }
  return { fetch, all }
}

/** 假钥匙串：values 为条目名 → 值；write 记录写入。 */
export function fakeKeychain(values = {}, redact) {
  const writes = []
  return {
    writes,
    async read(service) {
      if (values[service] === undefined)
        return { ok: false, reason: 'missing', message: `钥匙串中没有条目 ${service}` }
      redact?.add(values[service])
      return { ok: true, value: values[service], source: 'keychain' }
    },
    async write(service, value) {
      redact?.add(value)
      writes.push({ service, value })
      values[service] = value
    },
  }
}

/** 假时钟：sleep 直接推进时间。 */
export function fakeClock(start = Date.parse('2026-12-02T00:00:00Z')) {
  let current = start
  return {
    now: () => current,
    sleep: async (ms) => {
      current += ms
    },
    get elapsed() {
      return current - start
    },
  }
}

/**
 * 经 provision.mjs 的 run() 运行（真实注册表与运行器），外部依赖全部注入。
 * 返回退出码、全部输出（stdout + stderr）、清单 JSON、redact 与钥匙串假实现。
 */
export async function runProvision(
  argv,
  { fetch, keychain: values = {}, hosts = ['example.com'], env = {} } = {},
) {
  const redact = createRedactor()
  const keychain = fakeKeychain({ ...values }, redact)
  const output = []
  const dir = mkdtempSync(join(tmpdir(), 'growth-w4-'))
  const production = environmentTarget('production', {
    APP_URL: `https://${hosts[0] ?? 'example.com'}`,
    PLAUSIBLE_SITES: hosts.length > 1 ? hosts.map((host) => `${host}=${host}`).join(',') : '',
  })
  try {
    const code = await run([...argv, '--manifest-dir', dir], {
      // 临时目录作为仓库根：--apply 时清单会写 docs/growth-sources.md，不能写进真实仓库
      root: dir,
      targets: {
        template: null,
        environments: {
          production: hosts.length ? production : { ...production, hosts: [] },
          staging: environmentTarget('staging', { APP_URL: 'https://staging.example.com' }),
        },
        adminMcp: { enabled: false },
        analytics: { enabled: true, goals: [], props: [] },
      },
      env: { GROWTH_PROJECT: 'demo', ...env },
      keychain,
      redact,
      fetch,
      exec: async () => ({ code: 1, stdout: '', stderr: '' }),
      stdout: (text) => output.push(text),
      stderr: (text) => output.push(text),
    })
    let manifest
    try {
      manifest = JSON.parse(readFileSync(join(dir, 'demo.json'), 'utf8'))
    } catch {}
    const manifestText = (() => {
      try {
        return readFileSync(join(dir, 'demo.md'), 'utf8')
      } catch {
        return ''
      }
    })()
    return { code, out: output.join('\n'), manifest, manifestText, redact, keychain }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** 断言输出与清单中不含任何给定的密钥原值（及其 URL 编码形式）。 */
export function assertNoSecrets(assert, result, secrets) {
  const text = `${result.out}\n${JSON.stringify(result.manifest ?? {})}\n${result.manifestText ?? ''}`
  for (const secret of secrets) {
    assert.ok(!text.includes(secret), `输出中出现了密钥 ${secret.slice(0, 4)}…`)
    assert.ok(
      !text.includes(encodeURIComponent(secret)),
      `输出中出现了 URL 编码的密钥 ${secret.slice(0, 4)}…`,
    )
  }
}

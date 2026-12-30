import { createHash, createHmac, randomBytes } from 'node:crypto'
import { request as httpRequest } from 'node:http'
import { createAuth } from '@saas/auth'
import { createDb } from '@saas/db'
import { newId } from '@saas/shared'
import { createEmailVerificationToken } from 'better-auth/api'
import postgres from 'postgres'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { inspectPricingHtml, offerPrices } from '../../../../scripts/deploy/pricing-html.mjs'
import templateConfig from '../../../../template.config.ts'
import { prerenderedAuthPages } from '../../src/features/marketing/prerender.ts'
import { PROJECT_PRICING_KIND } from '../../src/features/marketing/pricing-kind.project.ts'
import { publicPricing } from '../../src/features/marketing/public-pricing.ts'
import { PROJECT_PRIVATE_PATHS } from '../../src/features/seo/private-paths.project.ts'
import { REPLY } from './model.ts'
import { modelKey, seedChat, seedPricing } from './seed.ts'

// 构建产物上的前置与主 Worker（run.mjs 起好环境后运行）。除注明的以外，请求都发给前置。

const context = JSON.parse(process.env.FRONT_TEST_CONTEXT ?? '{}') as {
  url: string
  main: { url: string; pid: number }
  fault: string
  noQueue: string
  noDatabase: string
  kvNamespace: string
  model: string
  database: string
  mainOnly: string
  secret: string
  stripeSecret: string
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/
const db = createDb({ connectionString: context.database })
// 另开连接：drizzle 包装过的客户端不能再用 sql.json
const sql = postgres(context.database)
const full = REPLY.join('')

const visit = (path: string, init?: RequestInit) =>
  fetch(new URL(path, context.url), { redirect: 'manual', ...init })
const cookieHeader = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(';')[0])
    .join('; ')

/** 用同一数据库与签名密钥注册并登录：HTTP 入口要过人机验证，会连外部服务 */
const auth = createAuth({ BETTER_AUTH_SECRET: context.secret, APP_URL: context.url }, db, {
  config: {
    ...templateConfig,
    auth: {
      ...templateConfig.auth,
      emailPassword: true,
      requireEmailVerification: false,
      oauth: [],
      turnstile: false,
    },
  },
  sendEmail: async () => {},
})

async function member() {
  const account = {
    email: `front-${newId()}@example.com`,
    password: randomBytes(16).toString('hex'),
  }
  const post = (path: string, body: object) =>
    auth.handler(
      new Request(`${context.url}/api/auth${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: context.url },
        body: JSON.stringify(body),
      }),
    )
  expect((await post('/sign-up/email', { ...account, name: 'Front' })).status).toBe(200)
  const cookie = cookieHeader(await post('/sign-in/email', account))
  const [row] = await sql<{ id: string; slug: string }[]>`
    select o.id, o.slug from organization o join "user" u on u.id = o.id where u.email = ${account.email}`
  if (!row) throw new Error('没有个人空间')
  return { email: account.email, cookie, userId: row.id, workspaceId: row.id, slug: row.slug }
}

type Member = Awaited<ReturnType<typeof member>>
let user: Member
let modelId = ''
let onSale: Awaited<ReturnType<typeof seedPricing>> = { plans: 0, amounts: [] }

beforeAll(async () => {
  const [provider] = templateConfig.billing.providers
  if (templateConfig.billing.enabled && provider)
    onSale = await seedPricing(sql, provider, PROJECT_PRICING_KIND)
  user = await member()
  modelId = await seedChat(sql, db, user.workspaceId)
})
afterAll(() => Promise.all([sql.end(), db.$client.end()]))

describe('静态内容', () => {
  it('首页与脚本由前置返回，带安全头、编号与缓存规则', async () => {
    const home = await visit('/', { headers: { 'x-request-id': 'forged' } })
    const html = await home.text()
    expect(home.status).toBe(200)
    expect(home.headers.get('x-request-id')).toMatch(UUID)
    expect(home.headers.get('x-frame-options')).toBe('DENY')
    const script = html.match(/\/assets\/[\w./-]+\.(?:js|css)/)?.[0] ?? ''
    const asset = await visit(script)
    expect(asset.status).toBe(200)
    expect(asset.headers.get('cache-control')).toContain('immutable')
    await asset.body?.cancel()
  })

  it('/favicon.ico 可以打开，带 .html 的地址跳到规范地址', async () => {
    const icon = await visit('/favicon.ico')
    expect(icon.status).toBe(200)
    await icon.body?.cancel()
    const page = await visit('/index.html?a=1')
    expect([page.status, page.headers.get('location')]).toEqual([307, '/?a=1'])
  })

  it('登录页的别名与大小写不同的语言前缀：首跳就带 noindex，公开页的跳转不带', async () => {
    const { enabled, locales, defaultLocale } = templateConfig.i18n
    const other = enabled ? locales.find((locale) => locale !== defaultLocale) : undefined
    const upper = other?.toUpperCase()
    const first = async (path: string, method: string) => {
      const response = await visit(path, { method })
      await response.body?.cancel()
      const { status, headers } = response
      return [status, headers.get('location'), headers.get('x-robots-tag')]
    }
    for (const method of ['GET', 'HEAD']) {
      const noindex = 'noindex, nofollow'
      if (authPages.includes('/login'))
        expect(await first('/login.html', method)).toEqual([307, '/login', noindex])
      expect(await first('/index.html', method)).toEqual([307, '/', null])
      if (!other || !upper) continue
      const prefix = `/${other.toLowerCase()}`
      if (authPages.includes(`${prefix}/login`))
        expect(await first(`${prefix}/login.html`, method)).toEqual([
          307,
          `${prefix}/login`,
          noindex,
        ])
      expect(await first(`/${upper}/login`, method)).toEqual([301, `${prefix}/login`, noindex])
      expect(await first(`/${defaultLocale.toUpperCase()}/login`, method)).toEqual([
        301,
        '/login',
        noindex,
      ])
      expect(await first(`/${upper}/legal/terms`, method)).toEqual([
        301,
        `${prefix}/legal/terms`,
        null,
      ])
    }
  })

  it('只有主 Worker 有的文件照常返回', async () => {
    const response = await visit(context.mainOnly)
    expect(response.status).toBe(200)
    expect(await response.text()).toContain('main-only')
  })

  it('两边都没有的文件是不缓存的 404', async () => {
    const response = await visit('/assets/missing.js')
    expect(response.status).toBe(404)
    expect(response.headers.get('cache-control')).toBe('no-store')
  })

  it('健康接口报告两个 Worker 的版本', async () => {
    const response = await visit('/api/health', {
      headers: { 'x-front-version': 'version=forged' },
    })
    const health = (await response.json()) as {
      version: string
      front: { version: string }
      db: { status: string }
      pricing: { pages: { path: string; lang: string; preview?: true }[] }
    }
    expect(health.front.version).toBe(health.version)
    expect(health.db.status).toBe('up')
    expect(health.pricing.pages).toEqual(
      pricingMode
        ? locales.map((lang, index) => ({
            path: pricingPages[index],
            lang,
            ...(pricingMode === 'preview' && { preview: true }),
          }))
        : [],
    )
    expect(response.headers.get('x-front-commit')).toBe(health.version)
  })
})

const pricingMode = publicPricing(templateConfig)
const locales = templateConfig.i18n.enabled
  ? templateConfig.i18n.locales
  : [templateConfig.i18n.defaultLocale]
const pricingPages = locales.map((locale) =>
  locale === templateConfig.i18n.defaultLocale ? '/pricing' : `/${locale.toLowerCase()}/pricing`,
)
const langOf = (page: string) => locales[pricingPages.indexOf(page)] ?? ''
/** 套餐区里去付款的链接：进应用，或项目自己登记的登录后入口（private-paths.project.ts） */
const paidLinks = (html: string) => {
  const area = html.slice(html.indexOf('data-pricing-state'), html.indexOf('id="pricing-faq"'))
  const entries = ['/app', ...PROJECT_PRIVATE_PATHS]
  return [...area.matchAll(/<a\b[^>]*href="([^"?#]*)/g)].filter(([, path]) =>
    entries.some((entry) => path?.endsWith(entry)),
  ).length
}
describe('定价页', () => {
  const pages = pricingPages

  it
    .skipIf(!templateConfig.billing.enabled)
    .each(
      pages.flatMap((page) =>
        ['CCBot/2.0', 'GPTBot/1.4', 'ChatGPT-User/1.0'].map((ua) => [page, ua]),
      ),
    )('%s：不执行脚本的 %s 看得到全部公开套餐的价格，报价与页面一致', async (page, agent) => {
    const response = await visit(page, { headers: { 'user-agent': agent } })
    const html = await response.text()
    expect(response.status).toBe(200)
    expect(offerPrices(html).sort()).toEqual(onSale.amounts)
    expect(inspectPricingHtml(html, langOf(page))).toEqual({})
    expect(paidLinks(html)).toBe(onSale.plans)
  })

  it.skipIf(!templateConfig.billing.enabled)(
    '目录已有、公告缓存为空时，匿名打开各语言定价页不查数据库',
    async () => {
      for (const page of pages) await (await visit(page)).body?.cancel()
      // 主 Worker 的本地键值存储；公告没有缓存时，读它必然要查库
      const announcement = `${context.main.url}/cdn-cgi/local/explorer/api/storage/kv/namespaces/${context.kvNamespace}/values/${encodeURIComponent('setting:site.announcement')}`
      await (await fetch(announcement, { method: 'DELETE' })).body?.cancel()
      expect((await fetch(announcement)).status).toBe(404)
      // 锁住全部业务表：任何一条查询都会停在等锁上，看得见。应用账号无权锁审计表，用迁移账号
      const waiting = () => sql`select query from pg_stat_activity
        where datname = current_database() and usename = current_user and wait_event_type = 'Lock'`
      const owner = postgres(process.env.MIGRATION_DATABASE_URL ?? '', { max: 1 })
      let other: Promise<unknown> | undefined
      try {
        await owner.begin(async (tx) => {
          const tables = await tx<{ name: string }[]>`
            select format('%I.%I', schemaname, tablename) as name from pg_tables where schemaname = 'public'`
          await tx.unsafe(
            `lock table ${tables.map(({ name }) => name).join(', ')} in access exclusive mode`,
          )
          for (const page of pages) {
            const response = await visit(page)
            expect(response.status).toBe(200)
            expect(offerPrices(await response.text()).sort()).toEqual(onSale.amounts)
          }
          expect(await waiting()).toEqual([])
          // 对照：已登录打开应用必然查会话，此时停在等锁上，说明上面的查法有效
          other = visit('/app', { headers: { cookie: user.cookie } }).then((response) =>
            response.body?.cancel(),
          )
          await expect
            .poll(async () => (await waiting()).map(({ query }) => query).join(), {
              timeout: 10_000,
            })
            .toContain('"session"')
        })
        // 锁随事务结束放开，应用页才返回
        await other
      } finally {
        await owner.end()
      }
    },
  )

  it.skipIf(!templateConfig.billing.enabled).each(pages)(
    '缺少邮件队列时 %s 仍显示价格、关闭购买入口，不缓存',
    async (page) => {
      const response = await fetch(context.noQueue + page)
      const html = await response.text()
      expect([response.status, response.headers.get('cache-control')]).toEqual([200, 'no-store'])
      expect(offerPrices(html).sort()).toEqual(onSale.amounts)
      expect(inspectPricingHtml(html, langOf(page))).toEqual({})
      // 应用此时打不开：价格在，去应用付款的链接没有
      expect(paidLinks(html)).toBe(0)
    },
  )

  it.skipIf(!templateConfig.billing.enabled).each(pages)(
    '缺少数据库绑定时 %s 是不缓存的加载态，没有报价',
    async (page) => {
      const response = await fetch(context.noDatabase + page)
      const html = await response.text()
      expect([response.status, response.headers.get('cache-control')]).toEqual([200, 'no-store'])
      expect(offerPrices(html)).toEqual([])
      expect(html).toContain('data-pricing-state="loading"')
    },
  )

  it('缺少绑定时，其他动态页面与接口照常 500', async () => {
    for (const base of [context.noQueue, context.noDatabase])
      for (const path of ['/app', '/api/health', '/api/auth/get-session']) {
        const response = await fetch(base + path, { redirect: 'manual' })
        await response.body?.cancel()
        expect([path, response.status]).toEqual([path, 500])
      }
  })

  it.skipIf(pricingMode !== 'preview').each(pages)(
    '只公开预告价格时 %s 的 HTML 里有价格，没有购买入口与报价，不依赖数据库',
    async (page) => {
      for (const base of [context.url, context.noQueue, context.noDatabase]) {
        const response = await fetch(base + page)
        expect(response.status).toBe(200)
        expect(inspectPricingHtml(await response.text(), langOf(page), true)).toEqual({})
      }
    },
  )

  it.skipIf(pricingMode !== null).each(pages)('没有公开定价页时 %s 是 404', async (page) => {
    const response = await visit(page)
    await response.body?.cancel()
    expect(response.status).toBe(404)
  })
})

const authPages = prerenderedAuthPages(locales, templateConfig.i18n.defaultLocale, templateConfig)
// 清单为空（全部保持动态）的项目没有静态的登录类页面
describe.skipIf(authPages.length === 0)('预渲染的登录、注册、忘记密码页', () => {
  it.each(authPages)(
    '%s 由前置返回同一份页面，不看 Cookie 与参数，安全头和缓存规则与首页相同',
    async (path) => {
      // 主 Worker 换成了只会答「main」的桩：能拿到页面就说明没有转发
      const plain = await fetch(context.fault + path)
      const html = await plain.text()
      expect(plain.status).toBe(200)
      expect(html).toContain('turnstileSiteKey')
      const personal = await fetch(
        `${context.fault}${path}?error=ACCESS_DENIED&redirect=%2Fapp%2Fsecret-target`,
        { headers: { cookie: `better-auth.last_used_login_method=google; ${user.cookie}` } },
      )
      expect(personal.status).toBe(200)
      expect(personal.headers.getSetCookie()).toEqual([])
      expect(await personal.text()).toBe(html)
      const home = await fetch(context.fault)
      await home.body?.cancel()
      const compared = [
        'cache-control',
        'x-frame-options',
        'x-content-type-options',
        'referrer-policy',
      ]
      for (const name of compared)
        expect(plain.headers.get(name), name).toBe(home.headers.get(name))
      expect(plain.headers.get('x-robots-tag')).toBe('noindex, nofollow')
      expect(home.headers.get('x-robots-tag')).toBeNull()
      const policy = plain.headers.get('content-security-policy-report-only') ?? ''
      expect(policy).toContain("'sha256-")
      expect(policy).toContain('https://challenges.cloudflare.com')
    },
  )

  it('带令牌的重置密码页仍由主 Worker 处理', async () => {
    const response = await fetch(`${context.fault}/reset-password?token=x`)
    expect(await response.text()).toBe('main')
  })
})

describe('登录', () => {
  it('未登录打开应用时跳到本站登录页，与直接访问主 Worker 相同', async () => {
    const path = `/app/${user.slug}/usage`
    const [viaFront, direct] = await Promise.all([
      visit(path),
      fetch(context.main.url + path, { redirect: 'manual' }),
    ])
    for (const response of [viaFront, direct]) {
      const { pathname, searchParams } = new URL(
        response.headers.get('location') ?? '',
        context.main.url,
      )
      expect([response.status, pathname, searchParams.get('redirect')]).toEqual([
        307,
        '/login',
        path,
      ])
    }
  })

  it('登录链接返回跳转与全部 Cookie，由浏览器自己跳转，之后能打开应用', async () => {
    const target = await member()
    const token = await createEmailVerificationToken(context.secret, target.email)
    const response = await visit(
      `/api/auth/verify-email?token=${token}&callbackURL=${encodeURIComponent('/app')}`,
    )
    expect([response.status, response.headers.get('location')]).toEqual([302, '/app'])
    expect(response.headers.getSetCookie().length).toBeGreaterThan(1)
    const app = await visit(`/app/${target.slug}/usage`, {
      headers: { cookie: cookieHeader(response) },
    })
    expect(app.status).toBe(200)
    await app.body?.cancel()
  })
})

describe('限流', () => {
  // 不带人机验证令牌：限流先扣 IP 次数再校验令牌，放行的请求停在 403，不连外部服务
  const signIn = (ip: string) =>
    visit('/api/auth/sign-in/email', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: context.url, 'cf-connecting-ip': ip },
      body: JSON.stringify({ email: 'limited@example.com', password: 'wrong-password' }),
    }).then(async (response) => {
      await response.body?.cancel()
      return response.status
    })

  it('计数在独立的 Worker 里：逐个与并发都从第 11 次起拦住，换一个 IP 不受影响', async () => {
    const sequential: number[] = []
    for (let i = 0; i < 12; i++) sequential.push(await signIn('198.51.100.1'))
    expect(sequential).toEqual([...Array(10).fill(403), 429, 429])
    const concurrent = await Promise.all(Array.from({ length: 30 }, () => signIn('198.51.100.2')))
    expect(concurrent.filter((status) => status === 403)).toHaveLength(10)
    expect(concurrent.filter((status) => status === 429)).toHaveLength(20)
  })
})

describe('请求体', () => {
  // 大正文接近接口上限 1 MiB：经两个进程转发，签名对得上就说明每个字节都没变
  describe.skipIf(
    !templateConfig.billing.enabled || !templateConfig.billing.providers.includes('stripe'),
  )('支付回调', () => {
    it.each([
      ['小正文', 0],
      ['约 1 MB', 1_000_000],
    ])('有效签名的支付回调原样到达并记录，改动一个字节就被拒绝：%s', async (_, size) => {
      const id = `evt_${newId()}`
      const filler = randomBytes(size / 2).toString('hex')
      // 多余的空格与非 ASCII 字符：正文重新编码过签名就对不上
      const body = `{ "id":"${id}",  "object":"event","api_version":"2026-09-30.endive","created":1,"livemode":false,
  "type":"customer.created","data":{"object":{"id":"cus_1","object":"customer","name":"测试 é","filler":"${filler}","last":"cus_1"}} }`
      const time = Math.floor(Date.now() / 1000)
      const signature = createHmac('sha256', context.stripeSecret)
        .update(`${time}.${body}`)
        .digest('hex')
      const deliver = (payload: string) =>
        visit('/api/billing/webhooks/stripe', {
          method: 'POST',
          headers: { 'stripe-signature': `t=${time},v1=${signature}` },
          body: payload,
        })
      const changed = body.replace('"last":"cus_1"', '"last":"cus_2"')
      expect(changed).not.toBe(body)
      expect((await deliver(changed)).status).toBe(400)
      expect((await deliver(body)).status).toBe(200)
      expect(await sql`select 1 from webhook_event where provider_event_id = ${id}`).toHaveLength(1)
    })
  })

  it('已登录的上传：申请、写入、确认、读回内容一致、下载', async () => {
    const post = (path: string, body: object, cookie = user.cookie) =>
      visit(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: context.url, cookie },
        body: JSON.stringify(body),
      })
    const bytes = randomBytes(64 * 1024)
    const { workspaceId } = user
    const declared = { workspaceId, mime: 'image/png', size: bytes.length }
    expect((await post('/api/files/uploads', declared, '')).status).toBe(404)
    const response = await post('/api/files/uploads', declared)
    expect(response.status).toBe(200)
    const upload = (await response.json()) as Record<string, unknown> & { uploadUrl: string }
    const [bucket = '', ...key] = decodeURIComponent(new URL(upload.uploadUrl).pathname)
      .slice(1)
      .split('/')
    // 浏览器直传的是真实 R2，本机没有这个接口：写进主 Worker 用的本地桶
    const object = `${context.main.url}/cdn-cgi/local/explorer/api/r2/buckets/${bucket}/objects/${encodeURIComponent(key.join('/'))}`
    const stored = await fetch(object, {
      method: 'PUT',
      headers: { 'content-type': 'image/png' },
      body: bytes,
    })
    expect(stored.status, await stored.text()).toBe(200)
    const [file] = await sql<
      { id: string }[]
    >`select id from file where workspace_id = ${workspaceId}`
    const completed = await post(`/api/files/${file?.id}/complete`, { workspaceId })
    expect(completed.status, await completed.text()).toBe(200)
    expect(await sql`select status from file where id = ${file?.id ?? ''}`).toEqual([
      { status: 'ready' },
    ])
    const saved = await fetch(object)
    expect(saved.status).toBe(200)
    const sha256 = (data: Uint8Array) => createHash('sha256').update(data).digest('hex')
    expect(sha256(new Uint8Array(await saved.arrayBuffer()))).toBe(sha256(bytes))
    const download = await visit(`/api/files/${file?.id}?workspaceId=${workspaceId}`, {
      headers: { cookie: user.cookie },
    })
    expect(download.status).toBe(302)
    expect(new URL(download.headers.get('location') ?? '').pathname).toBe(
      new URL(upload.uploadUrl).pathname,
    )
  })

  it('8 MB 请求体的哈希、签名头与方法不变（故障用主 Worker）', async () => {
    const body = randomBytes(8 * 1024 * 1024)
    const response = await fetch(`${context.fault}/api/digest`, {
      method: 'PUT',
      headers: { 'x-signature': 'abc=' },
      body,
    })
    expect(await response.json()).toEqual({
      method: 'PUT',
      size: body.length,
      sha256: createHash('sha256').update(body).digest('hex'),
      signature: 'abc=',
    })
  })
})

const finished = async () =>
  ((await (await fetch(`${context.model}/state`)).json()) as { finished: number }).finished

describe('流式对话与 WebSocket', () => {
  it.skipIf(!templateConfig.ai.text.enabled)(
    '回复边生成边到达；中途断开后仍写完并结算一次',
    async () => {
      const before = await finished()
      const leave = new AbortController()
      const response = await visit('/api/ai/chat', {
        method: 'POST',
        signal: leave.signal,
        headers: { 'content-type': 'application/json', origin: context.url, cookie: user.cookie },
        body: JSON.stringify({
          slug: user.slug,
          modelId,
          message: { role: 'user', parts: [{ type: 'text', text: 'hello' }] },
        }),
      })
      expect(response.status).toBe(200)
      const conversation = response.headers.get('x-conversation-id') ?? ''
      let received = ''
      for await (const chunk of response.body?.pipeThrough(new TextDecoderStream()) ?? []) {
        received += chunk
        if (received.includes('word1')) break
      }
      expect(received).toContain('word1')
      // 收到开头时模型还没写完：响应没有被攒成一整段
      expect(await finished()).toBe(before)
      leave.abort()
      const reply = () => sql<{ id: string; status: string; parts: unknown }[]>`
        select id, status, parts from ai_message
        where conversation_id = ${conversation} and role = 'assistant'`
      await expect
        .poll(async () => (await reply())[0]?.status, { timeout: 15_000 })
        .toBe('completed')
      const [saved] = await reply()
      expect(JSON.stringify(saved?.parts)).toContain(full.trim())
      const ledger = await sql`select type from credit_ledger where ref_id = ${saved?.id ?? ''}`
      expect(ledger).toEqual([{ type: 'consume' }])
    },
  )

  it('访客断开会传给主 Worker（故障用主 Worker）', async () => {
    const state = async () => (await fetch(`${context.fault}/api/stream/state`)).json()
    const leave = new AbortController()
    const response = await fetch(`${context.fault}/api/stream`, { signal: leave.signal })
    const reader = response.body?.getReader()
    expect(new TextDecoder().decode((await reader?.read())?.value)).toContain('tick')
    expect(await state()).toEqual({ aborted: false })
    leave.abort()
    // 机器忙时断开要过一会儿才传到
    await expect.poll(state, { timeout: 10_000 }).toEqual({ aborted: true })
  })

  it.skipIf(!('agents' in templateConfig.plugins))(
    '登录后的 WebSocket 能收发消息，重连后内容还在；未登录不能连接',
    async () => {
      const id = newId()
      await sql`insert into ai_conversation (id,workspace_id,user_id,title,model_key,kind,agent_id)
        values (${id},${user.workspaceId},${user.userId},'Front',${modelKey},'agent','assistant')`
      const path = `/agents/agent-conversation/${id}`
      const refused = await new Promise<number | undefined>((done, reject) => {
        httpRequest(new URL(path, context.url), {
          headers: {
            connection: 'Upgrade',
            upgrade: 'websocket',
            'sec-websocket-version': '13',
            'sec-websocket-key': randomBytes(16).toString('base64'),
          },
        })
          .on('response', (response) => {
            response.resume()
            done(response.statusCode)
          })
          .on('upgrade', (_, socket) => {
            socket.destroy()
            done(101)
          })
          .on('error', reject)
          .end()
      })
      expect(refused).toBe(401)

      const connect = async () => {
        // Node 的 WebSocket 支持第二个参数带请求头，DOM 类型里没有
        const socket = new WebSocket(new URL(path, context.url.replace('http', 'ws')), {
          headers: { cookie: user.cookie, origin: context.url },
        } as unknown as string[])
        const state = { text: '' }
        socket.addEventListener('message', ({ data }) => {
          state.text += data
        })
        await new Promise((done, reject) => {
          socket.addEventListener('open', done, { once: true })
          socket.addEventListener('error', reject, { once: true })
        })
        return { socket, state }
      }
      const first = await connect()
      const message = {
        id: newId(),
        role: 'user',
        parts: [{ type: 'text', text: 'over the socket' }],
      }
      first.socket.send(
        JSON.stringify({
          type: 'cf_agent_use_chat_request',
          id: newId(),
          init: { method: 'POST', body: JSON.stringify({ messages: [message] }) },
        }),
      )
      await expect.poll(() => first.state.text, { timeout: 15_000 }).toContain('word14')
      await expect
        .poll(() => sql`select status from ai_agent_turn where conversation_id = ${id}`, {
          timeout: 10_000,
        })
        .toEqual([{ status: 'completed' }])
      first.socket.close()
      const second = await connect()
      const history = await visit(`${path}/get-messages`, { headers: { cookie: user.cookie } })
      expect(await history.text()).toContain('over the socket')
      second.socket.close()
    },
  )
})

it('分享卡片：两次返回同样的图片，字体取自主 Worker 自己的静态文件', async () => {
  const admin = await member()
  await sql`update "user" set role = 'admin' where id = ${admin.userId}`
  const created = await visit('/api/dev/share-cards', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: context.url, cookie: admin.cookie },
    body: JSON.stringify({ action: 'create' }),
  })
  expect(created.status).toBe(200)
  const { page } = (await created.json()) as { page: string }
  const share = await visit(page)
  expect(share.status).toBe(200)
  const html = await share.text()
  const image = html.match(/property="og:image" content="([^"]+)"/)?.[1]?.replaceAll('&amp;', '&')
  expect(new URL(image ?? '').origin).toBe(context.url)
  const card = async () => {
    const response = await visit(image ?? '')
    expect([response.status, response.headers.get('content-type')]).toEqual([200, 'image/png'])
    return Buffer.from(await response.arrayBuffer())
  }
  const body = await card()
  expect([body.readUInt32BE(16), body.readUInt32BE(20)]).toEqual([1200, 630])
  expect((await card()).equals(body)).toBe(true)
})

describe('主 Worker 故障', () => {
  it('绑定调用抛错：动态请求是带编号、不缓存的 503，首页照常', async () => {
    const response = await fetch(`${context.fault}/api/throw`)
    expect(response.status).toBe(503)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('x-request-id')).toMatch(UUID)
    expect(await response.text()).toBe('Service Unavailable')
    const home = await fetch(context.fault)
    expect(home.status).toBe(200)
    await home.body?.cancel()
  })

  it('主 Worker 自己返回的 503 原样透传', async () => {
    const response = await fetch(`${context.fault}/api/busy`)
    expect(response.status).toBe(503)
    expect(await response.text()).toBe('busy')
    expect(response.headers.get('retry-after')).toBe('7')
    expect(response.headers.get('cache-control')).toBe('private')
    expect(response.headers.getSetCookie()).toEqual(['a=1; Path=/', 'b=2; Path=/; HttpOnly'])
  })

  // 放最后：之后的用例没有主 Worker 可用
  it('停掉主 Worker 进程后首页仍是 200', async () => {
    process.kill(-context.main.pid, 'SIGKILL')
    await expect
      .poll(
        () =>
          fetch(context.main.url).then(
            () => 'up',
            () => 'down',
          ),
        { timeout: 10_000 },
      )
      .toBe('down')
    const home = await visit('/')
    expect(home.status).toBe(200)
    expect(await home.text()).toContain('<html')
  })
})

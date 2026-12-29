import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readdir, readFile, rm, symlink } from 'node:fs/promises'
import { createServer } from 'node:http'
import { type AddressInfo, connect, createServer as createTcpServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createAuth } from '@saas/auth'
import { defineTemplateConfig } from '@saas/config'
import { getCreditBalance, grant } from '@saas/credits'
import { aiModel, createDb, plan, planPrice, subscription } from '@saas/db'
import { DEFAULT_FREE_FEATURES } from '@saas/entitlements'
import { newId } from '@saas/shared'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { activeLocales } from '../../../scripts/i18n-project.ts'
import { localePrefix } from '../../../src/features/i18n/locale-url.ts'
import { templateConfig } from '../../../src/server/template-config.ts'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const databaseUrl = process.env.NODE_PRODUCTION_DATABASE_URL
const valkeyUrl = process.env.TEST_VALKEY_URL
if (!databaseUrl || !valkeyUrl) throw new Error('Missing production smoke resources')
const db = createDb(databaseUrl, { max: 3 })
const sql = db.$client
const secret = 'production-smoke-secret-at-least-32-characters'
const appUrl = 'https://example.com'
const fixtureId = newId()
const modelId = newId()
const planId = newId()
const priceId = newId()
let userId: string
let slug: string
let cookie: string
let signOutCookie: string
let child: ChildProcess
let productionEnv: NodeJS.ProcessEnv
let base: string
let childExit: Promise<unknown[]>
let jobs: ChildProcess
let jobsExit: Promise<unknown[]>
let owners: string
let jobsBase: string
const logs: { event?: string; requestId?: string }[] = []
let upstreamCompleted = 0
let upstreamCanceled = 0
const upstream = createServer(async (request, response) => {
  let body = ''
  for await (const chunk of request) body += String(chunk)
  expect(request.url).toBe('/v1/chat/completions')
  expect(request.headers.authorization).toBe('Bearer fixture-key')
  expect(request.headers['cf-aig-authorization']).toBeUndefined()
  expect(JSON.parse(body)).toMatchObject({ model: 'mock-model', stream: true })
  response.on('close', () => {
    if (!response.writableFinished) upstreamCanceled++
  })
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  const emit = (value: unknown) => response.write(`data: ${JSON.stringify(value)}\n\n`)
  emit({ choices: [{ index: 0, delta: { content: 'first ' } }] })
  // 保证客户端已断开、或 SIGTERM 已发出后才送最终 usage。
  await new Promise((resolve) => setTimeout(resolve, 1000))
  emit({ choices: [{ index: 0, delta: { content: 'last' } }] })
  emit({
    choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    usage: { prompt_tokens: 100, completion_tokens: 1000 },
  })
  response.end('data: [DONE]\n\n')
  upstreamCompleted++
})

beforeAll(async () => {
  const auth = createAuth({ APP_URL: appUrl, BETTER_AUTH_SECRET: secret }, db, {
    config: defineTemplateConfig({
      app: { name: 'Smoke', url: appUrl, supportEmail: 'support@example.com' },
      auth: { oauth: [], turnstile: false },
    }),
    sendEmail: async () => {},
  })
  const signed = await auth.handler(
    new Request(`${appUrl}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: appUrl },
      body: JSON.stringify({
        email: `${fixtureId}@production-smoke.example`,
        password: 'correct-horse-battery-staple',
        name: 'Production smoke',
      }),
    }),
  )
  expect(signed.status).toBe(200)
  userId = ((await signed.json()) as { user: { id: string } }).user.id
  cookie = signed.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ')
  const secondSession = await auth.handler(
    new Request(`${appUrl}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: appUrl },
      body: JSON.stringify({
        email: `${fixtureId}@production-smoke.example`,
        password: 'correct-horse-battery-staple',
      }),
    }),
  )
  expect(secondSession.status).toBe(200)
  signOutCookie = secondSession.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ')
  const [workspace] = await sql<
    { slug: string }[]
  >`select slug from organization where id = ${userId}`
  if (!workspace) throw new Error('Missing fixture workspace')
  slug = workspace.slug
  await grant(db, { workspaceId: userId, source: 'admin', sourceRef: fixtureId, amount: 100 })
  await db.insert(aiModel).values({
    id: modelId,
    key: `production-${fixtureId}`,
    kind: 'text',
    provider: 'openai',
    providerModelId: 'mock-model',
    pricing: { mode: 'token', inputPer1k: 10, outputPer1k: 10 },
    paramsSchema: { 'x-text': { maxOutputTokens: 2000 } },
  })
  await db.insert(plan).values({
    id: planId,
    key: `production-${fixtureId}`,
    name: 'Smoke',
    type: 'subscription',
    credits: 0,
    features: { ...DEFAULT_FREE_FEATURES, models: [`production-${fixtureId}`] },
  })
  await db.insert(planPrice).values({
    id: priceId,
    planId,
    provider: 'stripe',
    providerPriceId: fixtureId,
    amount: 0,
    currency: 'USD',
    interval: 'month',
  })
  await db.insert(subscription).values({
    workspaceId: userId,
    planId,
    planPriceId: priceId,
    provider: 'stripe',
    providerSubscriptionId: fixtureId,
    status: 'active',
    currentPeriodEnd: new Date(Date.now() + 86_400_000),
    lastEventAt: new Date(),
  })
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const upstreamPort = (upstream.address() as AddressInfo).port
  const portProbe = createServer().listen(0, '127.0.0.1')
  await once(portProbe, 'listening')
  const port = (portProbe.address() as AddressInfo).port
  await new Promise<void>((resolve) => portProbe.close(() => resolve()))
  base = `http://127.0.0.1:${port}`
  productionEnv = {
    DATABASE_URL: databaseUrl,
    VALKEY_URL: valkeyUrl,
    BETTER_AUTH_SECRET: secret,
    APP_URL: appUrl,
    GOOGLE_CLIENT_ID: 'fixture',
    GOOGLE_CLIENT_SECRET: 'fixture',
    GITHUB_CLIENT_ID: 'fixture',
    GITHUB_CLIENT_SECRET: 'fixture',
    TURNSTILE_SITE_KEY: 'fixture',
    TURNSTILE_SECRET_KEY: 'fixture',
    CACHE_NAMESPACE: `production-${fixtureId}`,
    HOST: '127.0.0.1',
    PORT: String(port),
    SHUTDOWN_TIMEOUT_MS: '5000',
    OPENAI_BASE_URL: `http://127.0.0.1:${upstreamPort}/v1`,
    OPENAI_API_KEY: 'fixture-key',
  }
  const jobsPortProbe = createServer().listen(0, '127.0.0.1')
  await once(jobsPortProbe, 'listening')
  const jobsPort = (jobsPortProbe.address() as AddressInfo).port
  await new Promise<void>((resolve) => jobsPortProbe.close(() => resolve()))
  jobsBase = `http://127.0.0.1:${jobsPort}`
  owners = await mkdtemp(join(tmpdir(), 'web-jobs-production-'))
  jobs = spawn(process.execPath, ['.output/server/index.mjs'], {
    cwd: fileURLToPath(new URL('../../../../jobs/', import.meta.url)),
    env: {
      ...productionEnv,
      PORT: String(jobsPort),
      JOB_EXECUTOR_ID: `web-smoke-${fixtureId}`,
      JOB_OWNERSHIP_DIRECTORY: owners,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  jobs.stdout?.resume()
  jobs.stderr?.resume()
  jobsExit = once(jobs, 'exit')
  await vi.waitFor(
    async () => {
      if (jobs.exitCode !== null) throw new Error('Production jobs exited before listen')
      expect(
        await fetch(`${jobsBase}/internal/live`).then(
          (res) => res.status,
          () => 0,
        ),
      ).toBe(200)
    },
    { timeout: 8000 },
  )
  productionEnv.JOBS_URL = jobsBase
  child = spawn(process.execPath, ['.output/server/index.mjs'], {
    cwd: root,
    env: productionEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let logBuffer = ''
  child.stdout?.on('data', (chunk) => {
    logBuffer += String(chunk)
    const lines = logBuffer.split('\n')
    logBuffer = lines.pop() ?? ''
    for (const line of lines) {
      if (line.startsWith('{')) logs.push(JSON.parse(line))
    }
  })
  child.stderr?.resume()
  childExit = once(child, 'exit')
  await vi.waitFor(
    async () => {
      if (child.exitCode !== null) throw new Error('Production web exited before listen')
      const status = await fetch(`${base}/internal/live`).then(
        (res) => res.status,
        () => 0,
      )
      expect(status).toBe(200)
    },
    { timeout: 8000 },
  )
})

afterAll(async () => {
  if (child?.exitCode === null) {
    child.kill('SIGTERM')
    await childExit
  }
  if (jobs?.exitCode === null) {
    jobs.kill('SIGTERM')
    await jobsExit
  }
  if (owners) await rm(owners, { recursive: true, force: true })
  await new Promise<void>((resolve) => upstream.close(() => resolve()))
  if (userId) {
    await sql`delete from ai_message where workspace_id = ${userId}`
    await sql`delete from ai_conversation where workspace_id = ${userId}`
    await sql`delete from credit_hold_allocation where hold_id in (select id from credit_hold where workspace_id = ${userId})`
    await sql`delete from credit_ledger where workspace_id = ${userId}`
    await sql`delete from credit_hold where workspace_id = ${userId}`
    await sql`delete from credit_grant where workspace_id = ${userId}`
    await sql`delete from credit_debt where workspace_id = ${userId}`
    await sql`delete from subscription where workspace_id = ${userId}`
    await sql`delete from session where user_id = ${userId}`
    await sql`delete from account where user_id = ${userId}`
    await sql`delete from member where user_id = ${userId}`
    await sql`delete from organization where id = ${userId}`
    await sql`delete from "user" where id = ${userId}`
  }
  await sql`delete from ai_model where id = ${modelId}`
  await sql`delete from plan_price where id = ${priceId}`
  await sql`delete from plan where id = ${planId}`
  await db.close()
})

it('serves production SSR, Server Function RPC, static assets and no-DB prerender output', async () => {
  const live = await fetch(`${base}/internal/live`)
  expect(await live.json()).toMatchObject({ version: expect.stringMatching(/^[a-f0-9]{40}$/) })
  const ssr = await fetch(`${base}/login`)
  expect(ssr.status).toBe(200)
  expect(ssr.headers.get('x-request-id')).toMatch(/^[a-f0-9-]{36}$/)
  const html = await ssr.text()
  await expect
    .poll(() =>
      logs.some(
        (line) =>
          line.event === 'http.request' && line.requestId === ssr.headers.get('x-request-id'),
      ),
    )
    .toBe(true)
  expect(html).toContain('</html>')
  const asset = html.match(/href="([^"]+\.css)"/)?.[1]
  expect(asset).toBeDefined()
  const stylesheet = await fetch(new URL(asset ?? '', base))
  expect(stylesheet.status).toBe(200)
  // 构建资源由 Nitro 设置缓存头，分享卡片字体由 HTTP 入口设置，两者都要与 Workers 一致。
  const headers = await readFile(`${root}/public/_headers`, 'utf8')
  expect(headers).toContain(
    `/assets/*\n  Cache-Control: ${stylesheet.headers.get('cache-control')}\n`,
  )
  const font = await fetch(`${base}/fonts/share-card/inter-latin-400-normal.woff.bin`)
  expect(font.status).toBe(200)
  expect(headers).toContain(
    `/fonts/share-card/*\n  Cache-Control: ${font.headers.get('cache-control')}\n`,
  )
  expect((await fetch(`${base}/_headers`)).status).toBe(404)
  // 缺失的静态文件不能带 Nitro 按路径加的一年缓存，也不渲染页面
  for (const path of [
    '/assets/missing.js',
    '/%61ssets/missing.css',
    '/assets/missing.js.map',
    '/fonts/share-card/missing.otf',
    '/og/missing.png',
  ]) {
    const missing = await fetch(`${base}${path}`)
    expect(missing.status, path).toBe(404)
    expect(missing.headers.get('cache-control'), path).toBe('no-store')
    expect(await missing.text(), path).toBe('Not Found')
  }
  const files = await readdir(`${root}/.output/server/_ssr`)
  const originFile = files.find(
    (file) => file.startsWith('origin.functions-') && file.endsWith('.mjs'),
  )
  expect(originFile).toBeDefined()
  const source = await readFile(`${root}/.output/server/_ssr/${originFile}`, 'utf8')
  const id = source.match(/id: "([a-f0-9]+)",\s*name: "getSeoOrigin"/)?.[1]
  expect(id).toBeDefined()
  const rpc = await fetch(`${base}/_serverFn/${id}`, {
    headers: { 'x-tsr-serverFn': 'true', origin: base, 'sec-fetch-site': 'same-origin' },
  })
  expect(rpc.status).toBe(200)
  expect(await rpc.text()).toContain(appUrl)
  // 无框架头的原始调用：函数返回值不是 Response（扫描器整页打开）回 400，不再是框架的 500
  const sameOrigin = { origin: base, 'sec-fetch-site': 'same-origin' }
  const raw = await fetch(`${base}/_serverFn/${id}`, { headers: sameOrigin })
  expect(raw.status).toBe(400)
  expect(raw.headers.get('cache-control')).toBe('no-store')
  // 地址栏直接打开：框架同源校验先于守卫，裸 GET 与 Sec-Fetch-Site: none 都是 403
  expect((await fetch(`${base}/_serverFn/${id}`)).status).toBe(403)
  expect(
    (await fetch(`${base}/_serverFn/${id}`, { headers: { 'sec-fetch-site': 'none' } })).status,
  ).toBe(403)
  // 函数 ID 为空（含编码后的 `/%5FserverFn/`）或不存在（扫描器常探）：带不带同源头、框架头都回 404 且不缓存，不再是框架的 500；
  // 无尾斜杠的 `/_serverFn` 不是函数地址，走页面路由的 404
  for (const path of [
    '/_serverFn/',
    '/_serverFn//',
    '/%5FserverFn/',
    '/%5FserverFn//',
    '/_serverFn/deadbeef',
  ])
    for (const headers of [sameOrigin, { ...sameOrigin, 'x-tsr-serverFn': 'true' }]) {
      const missing = await fetch(`${base}${path}`, { headers })
      expect(missing.status).toBe(404)
      expect(missing.headers.get('cache-control')).toBe('no-store')
      expect(missing.headers.get('content-type')).toContain('text/plain')
    }
  expect((await fetch(`${base}/_serverFn/`)).status).toBe(404)
  expect((await fetch(`${base}/_serverFn`)).status).toBe(404)
  const ids = new Map<string, string>()
  for (const file of files) {
    if (!file.endsWith('.mjs')) continue
    const code = await readFile(`${root}/.output/server/_ssr/${file}`, 'utf8')
    for (const match of code.matchAll(/id: "([a-f0-9]+)",\s*name: "(\w+)"/g))
      ids.set(match[2] as string, match[1] as string)
  }
  // 原生 GET 表单：函数返回跳转（未登录的设置页数据）时照常跳转
  const nativeGet = await fetch(`${base}/_serverFn/${ids.get('getAccount')}`, {
    headers: sameOrigin,
    redirect: 'manual',
  })
  expect(nativeGet.status).toBeGreaterThanOrEqual(300)
  expect(nativeGet.status).toBeLessThan(400)
  // 函数地址不能作为登录后的去处；直接打开页面时带上原地址
  expect(nativeGet.headers.get('location')).not.toContain('redirect=')
  for (const path of ['/app/no-session/settings?from=mail', '/account']) {
    const page = await fetch(`${base}${path}`, { redirect: 'manual' })
    expect(page.status).toBe(307)
    expect(page.headers.get('location')).toBe(`/login?redirect=${encodeURIComponent(path)}`)
  }
  // 函数中间件里的真实错误（文件空间中间件的参数校验失败）：带不带框架头，都由框架序列化返回，不被守卫改成 400；
  // 内容由统一出口（server/public-error.ts）换成固定错误，不含参数校验的细节。
  // 守卫只在框架没有给出任何 Response 时介入，不看状态码；函数代码设置的 5xx 同样不改动（单测覆盖）。
  for (const headers of [sameOrigin, { ...sameOrigin, 'x-tsr-serverFn': 'true' }]) {
    const middlewareError = await fetch(`${base}/_serverFn/${ids.get('getFileStorageUsage')}`, {
      headers,
    })
    expect(middlewareError.status).not.toBe(400)
    expect(middlewareError.headers.get('x-tss-serialized')).toBe('true')
    const body = await middlewareError.text()
    expect(body).toContain('$TSR/t/server-error')
    expect(body).toContain('INTERNAL_ERROR')
    expect(body).not.toContain('invalid_type')
  }
  expect(await readFile(`${root}/.output/public/index.html`, 'utf8')).toContain('</html>')
  // 只预渲染实际启用的语言：关多语言时只有默认语言首页
  for (const locale of activeLocales(templateConfig.i18n))
    if (locale !== templateConfig.i18n.defaultLocale)
      expect(
        await readFile(`${root}/.output/public/${localePrefix(locale)}.html`, 'utf8'),
      ).toContain('</html>')
})

it('passes native production requests to all auth endpoints without clone failures', async () => {
  const session = await fetch(`${base}/api/auth/get-session`, { headers: { cookie } })
  expect(session.status).toBe(200)
  const identity = (await session.json()) as { user?: { id?: string } } | null
  expect(identity?.user?.id).toBe(userId)
  // 不提供 token，让当前模板的防刷返回明确错误；不调用外部 Turnstile。
  for (const endpoint of ['sign-up/email', 'sign-in/email']) {
    const response = await fetch(`${base}/api/auth/${endpoint}`, {
      method: 'POST',
      headers: { origin: appUrl, 'content-type': 'application/json' },
      body: JSON.stringify({
        email: `${fixtureId}@production-smoke.example`,
        password: 'correct-horse-battery-staple',
        name: 'Production smoke',
      }),
    })
    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ code: 'TURNSTILE_FAILED' })
  }
  // 真实注销第二个会话，保留 AI 断连验收使用的原会话。
  const signOut = await fetch(`${base}/api/auth/sign-out`, {
    method: 'POST',
    headers: { cookie: signOutCookie, origin: appUrl, 'content-type': 'application/json' },
    body: '{}',
  })
  expect(signOut.status).toBe(200)
  expect(await signOut.json()).toMatchObject({ success: true })
  const signedOut = await fetch(`${base}/api/auth/get-session?disableCookieCache=true`, {
    headers: { cookie: signOutCookie },
  })
  expect(signedOut.status).toBe(200)
  expect((await signedOut.json()) === null).toBe(true)
})

it.skipIf(!templateConfig.plugins.media)(
  'refuses media before any hold while files are unavailable',
  async () => {
    const before =
      await sql`select count(*)::int as count from credit_hold where workspace_id = ${userId}`
    const media = await fetch(`${base}/api/ai/tasks`, {
      method: 'POST',
      headers: { cookie, origin: appUrl, 'content-type': 'application/json' },
      body: JSON.stringify({ slug, modelId, params: {} }),
    })
    expect(media.status).toBe(503)
    expect(
      await sql`select count(*)::int as count from credit_hold where workspace_id = ${userId}`,
    ).toEqual(before)
  },
)

it('reports real jobs readiness and degrades when jobs stops', async () => {
  const jobsHealth = (await (await fetch(`${jobsBase}/internal/ready`)).json()) as {
    queue: { status: string }
    scheduler: { status: string; lastCronAt: string | null }
  }
  const response = await fetch(`${base}/api/health`)
  expect(response.headers.get('cache-control')).toBe('no-store')
  expect(await response.json()).toMatchObject({
    version: expect.stringMatching(/^[a-f0-9]{40}$/),
    db: { status: 'up' },
    cache: { status: 'up' },
    queue: jobsHealth.queue,
    scheduler: jobsHealth.scheduler,
  })
  jobs.kill('SIGTERM')
  expect(await jobsExit).toEqual([0, null])
  const stopped = await fetch(`${base}/api/health`)
  expect(stopped.status).toBe(503)
  expect(await stopped.json()).toMatchObject({
    queue: { status: 'down' },
    scheduler: { status: 'down' },
    version: expect.stringMatching(/^[a-f0-9]{40}$/),
  })
})

for (const configuration of ['missing', 'occupied port']) {
  it(`fails production startup with ${configuration} without exposing configuration values`, () => {
    const result = spawnSync(process.execPath, ['.output/server/index.mjs'], {
      cwd: root,
      env: configuration === 'missing' ? {} : productionEnv,
      encoding: 'utf8',
      timeout: 8000,
    })
    expect(result.status).toBe(1)
    expect(result.stdout + result.stderr).toContain('node.web.start_failed')
    expect(result.stdout + result.stderr).not.toMatch(
      /postgres:\/\/|redis:\/\/|fixture-key|production-smoke-secret|EADDRINUSE/,
    )
  })
}

it('经符号链接的目录启动时照常执行，不会什么都不做就正常退出', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'linked-release-'))
  try {
    await symlink(join(root, '.output'), join(dir, 'current'))
    const result = spawnSync(process.execPath, [join(dir, 'current/server/index.mjs')], {
      cwd: root,
      env: {},
      encoding: 'utf8',
      timeout: 8000,
    })
    expect(result.status).toBe(1)
    expect(result.stdout + result.stderr).toContain('node.web.start_failed')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

for (const terminate of [false, true]) {
  it(`settles full production usage after HTTP disconnect${terminate ? ' and SIGTERM' : ''}`, async () => {
    const response = await fetch(`${base}/api/ai/chat`, {
      method: 'POST',
      headers: { cookie, origin: appUrl, 'content-type': 'application/json' },
      body: JSON.stringify({
        slug,
        modelId,
        message: { role: 'user', parts: [{ type: 'text', text: 'hello' }] },
      }),
    })
    expect(response.status).toBe(200)
    const reader = response.body?.getReader()
    if (!reader) throw new Error('Missing chat stream')
    let streamed = ''
    await expect
      .poll(async () => {
        const { value } = await reader.read()
        streamed += new TextDecoder().decode(value)
        return streamed.includes('first ')
      })
      .toBe(true)
    const messageId = streamed.match(/"messageId":"([a-f0-9-]+)"/)?.[1]
    expect(messageId).toBeDefined()
    await reader.cancel()
    if (terminate) {
      child.kill('SIGTERM')
      expect(await childExit).toEqual([0, null])
    }
    await expect
      .poll(
        async () => {
          const [row] = await sql<
            { status: string }[]
          >`select status from ai_message where id = ${messageId as string}`
          return row?.status
        },
        { timeout: 5000 },
      )
      .toBe('completed')
    const [row] = await sql<
      {
        credits: number
        input_tokens: number
        output_tokens: number
        parts: unknown
        hold_id: string
      }[]
    >`select * from ai_message where id = ${messageId as string}`
    expect(row).toMatchObject({
      credits: 11,
      input_tokens: 100,
      output_tokens: 1000,
      parts: [{ type: 'text', text: 'first last' }],
    })
    const [reservation] =
      await sql`select status, captured_amount from credit_hold where id = ${row?.hold_id as string}`
    expect(reservation).toMatchObject({ status: 'captured', captured_amount: 11 })
    expect((await getCreditBalance(db, userId)).available).toBe(terminate ? 78 : 89)
    expect(upstreamCompleted).toBe(terminate ? 2 : 1)
    expect(upstreamCanceled).toBe(0)
  })
}

it.skipIf(!templateConfig.plugins.studio)(
  'keeps the status and code of business errors thrown by runtime resources',
  async () => {
    // 单独端口：共用的 web 进程可能还在监听 base
    const portProbe = createServer().listen(0, '127.0.0.1')
    await once(portProbe, 'listening')
    const webPort = (portProbe.address() as AddressInfo).port
    await new Promise<void>((resolve) => portProbe.close(() => resolve()))
    const webBase = `http://127.0.0.1:${webPort}`
    // 经本机转发连接缓存，断开后只影响这个进程
    const { hostname, port } = new URL(valkeyUrl)
    const sockets = new Set<Socket>()
    const proxy = createTcpServer((client) => {
      const target = connect(Number(port || 6379), hostname)
      for (const socket of [client, target]) {
        sockets.add(socket)
        socket.on('error', () => {})
      }
      client.pipe(target).pipe(client)
    }).listen(0, '127.0.0.1')
    await once(proxy, 'listening')
    const cache = new URL(valkeyUrl)
    cache.hostname = '127.0.0.1'
    cache.port = String((proxy.address() as AddressInfo).port)
    const disconnect = () => {
      proxy.close()
      for (const socket of sockets) socket.destroy()
    }
    const web = spawn(process.execPath, ['.output/server/index.mjs'], {
      cwd: root,
      env: { ...productionEnv, PORT: String(webPort), VALKEY_URL: cache.href },
      stdio: 'ignore',
    })
    const exited = once(web, 'exit')
    const report = async () => {
      const response = await fetch(`${webBase}/api/studio/reports`, {
        method: 'POST',
        headers: { origin: appUrl, 'content-type': 'application/json' },
        body: '{}',
      })
      return { status: response.status, body: await response.json() }
    }
    try {
      await vi.waitFor(
        async () => {
          if (web.exitCode !== null) throw new Error('Production web exited before listen')
          expect((await fetch(`${webBase}/internal/live`)).status).toBe(200)
        },
        { timeout: 8000 },
      )
      expect(await report()).toMatchObject({
        status: 400,
        body: { error: { code: 'INVALID_INPUT' } },
      })
      disconnect()
      expect(await report()).toEqual({
        status: 503,
        body: { error: { code: 'CACHE_UNAVAILABLE', message: 'Cache is unavailable' } },
      })
    } finally {
      disconnect()
      web.kill('SIGTERM')
      await exited
    }
  },
)

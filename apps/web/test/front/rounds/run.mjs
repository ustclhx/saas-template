// 数主 Worker 处理常用操作时要和数据库往返几轮（add-front-worker 任务 1.4，结果见其 design 第 11 节）。
// 用法：先 `pnpm build`，再 `node test/front/rounds/run.mjs [--json <文件>]`（在 apps/web 下，需要 Docker 与 Chromium）。
//
// 办法：真实构建产物的前置与主 Worker，一次性数据库，真浏览器从前置打开页面。
// - 数据库前有一个转发层（proxy.mjs），每次应答固定晚送到；同一时间在路上的往返算一轮，前后相接的才累加。
// - 主 Worker 的副本外包一层记录（entry.js、recorder.js）：KV、外部请求、队列等绑定各调用几次。
// - 交给后台的工作推迟到正文发完再开始（background.mjs），与响应自己等的分开。
// - 每一步各跑三遍：新启动的进程（KV 与进程内缓存都空）、缓存已热、缓存已热且延迟加大。
//   后两遍响应时间之差除以延迟之差，应与数出的往返轮数一致。
import { cpSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { chromium } from '@playwright/test'
import { createDb } from '@saas/db'
import postgres from 'postgres'
import { stubTurnstile } from '../../../e2e/turnstile.ts'
import { localDirectory, startLocalSite } from '../../../scripts/local-site.ts'
import { fallbackDevVars, mergeDevVars } from '../../../scripts/prerender-env.ts'
import { startModel } from '../model.ts'
import { seedChat } from '../seed.ts'
import { secrets, startDatabase } from '../services.mjs'
import { deferBackgroundIn } from './background.mjs'
import { startProxy } from './proxy.mjs'
import { summarize } from './summarize.mjs'

const { values } = parseArgs({ options: { json: { type: 'string' } } })
const web = fileURLToPath(new URL('../../../', import.meta.url))
const PASSWORD = 'correct-horse-battery'
const PASSES = [
  { name: '新启动', delay: 50, cold: true },
  { name: '缓存热', delay: 50 },
  { name: '缓存热、延迟加大', delay: 200 },
]

// 本次运行的临时文件（含浏览器的）都放进来，退出时一起删
process.env.TMPDIR = localDirectory()
const functions = serverFunctions()
const model = await startModel()
const database = await startDatabase()
const proxy = await startProxy(database)
const devVars = Object.entries({ ...secrets, OPENAI_BASE_URL: `${model.url}/v1` })
  .map(([key, value]) => `${key}=${value}\n`)
  .join('')
const options = {
  database: proxy.url,
  devVars: mergeDevVars(fallbackDevVars() ?? '', devVars),
  prepareMain(config, directory) {
    const copy = join(directory, 'worker')
    cpSync(join(web, 'dist/server'), copy, { recursive: true })
    for (const [from, to] of [
      ['entry.js', 'rounds-entry.js'],
      ['recorder.js', 'rounds-recorder.js'],
    ])
      cpSync(join(web, 'test/front/rounds', from), join(copy, to))
    deferBackgroundIn(copy)
    config.main = join(copy, 'rounds-entry.js')
  },
}
let site = await startLocalSite(options)
const sql = postgres(database)
const db = createDb(database)
const browser = await chromium.launch()
const results = []
/** 发起对话的账号：三遍共用第一遍注册的那个 */
let chatter

for (const pass of PASSES) {
  proxy.state.delay = pass.delay
  /** 第一遍里，每次打开页面都换一个新启动的站点；提交紧接着打开之后，用同一个 */
  const fresh = async () => {
    if (!pass.cold) return
    await site.stop()
    site = await startLocalSite(options)
  }
  /** 执行一步，等它引起的请求全部结束后汇总 */
  const measure = async (name, act) => {
    await collect()
    const started = performance.now()
    await act()
    console.log(`${pass.name} ${name} ${Math.round(performance.now() - started)}ms`)
    results.push({ step: name, pass: pass.name, delay: pass.delay, requests: await collect() })
    if (values.json) writeFileSync(values.json, JSON.stringify(results))
  }
  const email = `rounds-${pass.delay}-${Date.now()}@example.com`

  const member = await visitor()
  await measure('打开注册页', () => open(member, '/register'))
  await measure('提交注册', () => submit(member, email, 'Rounds'))
  await fresh()
  await measure('打开工作台', () => open(member, new URL(member.url()).pathname))
  await fresh()
  await measure('打开账单', () => open(member, `${new URL(member.url()).pathname}/billing`))
  chatter ??= await prepareChat(member, email)
  await member.context().close()

  await fresh()
  const guest = await visitor()
  await measure('打开登录页', () => open(guest, '/login'))
  await measure('提交登录', () => submit(guest, email))
  await guest.context().close()

  await fresh()
  const reader = await visitor()
  /** 页面脚本读实时价格的请求，留着在新启动的进程上单独重放 */
  let livePrice
  reader.on('request', (request) => {
    if (functions.get(request.url().match(/_serverFn\/(\w+)/)?.[1]) === 'getMarketingPricing')
      livePrice = request
  })
  await measure('打开定价页', async () => {
    await open(reader, '/pricing')
    // 新启动时页面先给快照，约一秒后脚本才读实时价格
    if (pass.cold) for (let i = 0; !livePrice && i < 50; i++) await reader.waitForTimeout(100)
  })
  if (livePrice) {
    const { origin, pathname, search } = new URL(livePrice.url())
    const sent = Object.entries(await livePrice.allHeaders())
    await reader.context().close()
    await fresh()
    // 来源要换成现在的站点，否则会被当作跨站请求拦下
    const headers = Object.fromEntries(
      sent.map(([name, value]) => [name, value.replaceAll(origin, site.url)]),
    )
    await measure('单独读实时价格', async () => {
      const response = await fetch(site.url + pathname + search, { headers })
      if (response.status !== 200) throw new Error(`实时价格返回 ${response.status}`)
      await response.text()
    })
  } else await reader.context().close()

  await fresh()
  let conversationId
  const chat = async () => {
    const response = await fetch(`${site.url}/api/ai/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: site.url, cookie: chatter.cookie },
      body: JSON.stringify({
        slug: chatter.slug,
        modelId: chatter.modelId,
        ...(conversationId && { conversationId }),
        message: { role: 'user', parts: [{ type: 'text', text: 'hello' }] },
      }),
    })
    if (response.status !== 200)
      throw new Error(`对话返回 ${response.status}：${await response.text()}`)
    conversationId = response.headers.get('x-conversation-id')
    await response.text()
  }
  await measure('新对话第一条', chat)
  await measure('同一对话再发一条', chat)
}

await browser.close()
await Promise.all([sql.end(), db.$client.end()])
await site.stop()
proxy.stop()
model.stop()
console.log(summarize(results))
process.exit(0)

async function prepareChat(page, email) {
  const cookies = await page.context().cookies()
  const [workspace] = await sql`
    select o.id, o.slug from organization o join "user" u on u.id = o.id where u.email = ${email}`
  return {
    cookie: cookies.map(({ name, value }) => `${name}=${value}`).join('; '),
    slug: workspace.slug,
    modelId: await seedChat(sql, db, workspace.id),
  }
}

async function visitor() {
  const context = await browser.newContext()
  // 后注册的先执行：先拦掉站外请求，再放本机的人机验证桩
  await context.route(
    (url) => url.origin !== site.url,
    (route) => route.abort(),
  )
  const page = await context.newPage()
  await stubTurnstile(page)
  return page
}

async function open(page, path) {
  const response = await page.goto(new URL(path, site.url).href, { waitUntil: 'networkidle' })
  if (response?.status() !== 200) throw new Error(`${path} 返回 ${response?.status()}`)
}

async function submit(page, email, name) {
  const form = page.locator('form:has(input[type=password])')
  if (name) await form.locator('input[autocomplete=name]').fill(name)
  await form.locator('input[type=email]').fill(email)
  await form.locator('input[type=password]').fill(PASSWORD)
  await form.locator('button[type=submit]').click()
  await page.waitForURL(/\/app\/u-/)
  await page.waitForLoadState('networkidle')
}

/** 取走到目前为止的记录；连续一段时间没有新记录才算这一步结束（含响应后的异步工作） */
async function collect() {
  const events = []
  const trips = []
  for (let quiet = 0; quiet < 3; ) {
    await new Promise((done) => setTimeout(done, 200 + proxy.state.delay))
    const fresh = await (await fetch(`${site.main.url}/__rounds`)).json()
    const crossed = proxy.drain()
    quiet = fresh.length + crossed.length ? 0 : quiet + 1
    events.push(...fresh)
    trips.push(...crossed)
  }
  return events
    .filter(({ kind }) => kind === 'request')
    .sort((a, b) => a.start - b.start)
    .map((request) => ({
      ...request,
      name: request.name.replace(/\/_serverFn\/(\w+)/, (all, id) => functions.get(id) ?? all),
      trips: trips.filter((trip) => trip.request === request.request),
      calls: events.filter(
        (event) => event.kind !== 'request' && event.request === request.request,
      ),
    }))
}

/** 服务端函数的地址是编号，按构建产物里的登记换成函数名 */
function serverFunctions() {
  const directory = join(web, 'dist/server/assets')
  const names = new Map()
  for (const file of readdirSync(directory).filter((name) => name.endsWith('.js')))
    for (const [, id, name] of readFileSync(join(directory, file), 'utf8').matchAll(
      /createServerRpc\(\{\s*id: "(\w+)",\s*name: "(\w+)"/g,
    ))
      names.set(id, name)
  return names
}

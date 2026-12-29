import { readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { stripVTControlCharacters } from 'node:util'
import { expect, type Locator, type Page, type Response } from '@playwright/test'
import type { Database } from '@saas/db'
import { DEFAULT_FREE_FEATURES } from '@saas/entitlements'
import { newId } from '@saas/shared'
import { loadEnv } from 'vite'
import templateConfig from '../../../template.config.ts'
import { serverLogPath } from './server-log.ts'
import type { SiteverifyBranch } from './turnstile.ts'

/**
 * 等待客户端水合完成：根布局的 effect 在整棵树水合后给 <html> 写入 data-hydrated（root-document.tsx）。
 * 角标、按钮可用状态、对话记录等只在水合后出现；CI 的 dev 服务器水合需 4–6 秒，超过默认 5 秒的
 * 断言超时（#391）。goto / reload 后、断言这类状态前调用。
 */
export async function hydrated(page: Page) {
  await expect(page.locator('html[data-hydrated]')).toBeAttached({ timeout: 30_000 })
}

/**
 * 页面标题（设计规范 §6）：侧边栏布局下只在顶部条的 h1（没有导航项的子页面经 AppShellBar 设置，水合后出现），
 * 正文不再渲染页面级标题 `bodyTitle`；顶部布局下由正文渲染。
 */
export async function expectPageTitle(page: Page, title: string, bodyTitle = title) {
  if (templateConfig.ui.appLayout !== 'sidebar') {
    await expect(page.getByRole('heading', { name: bodyTitle, exact: true })).toBeVisible()
    return
  }
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(title)
  await expect(page.getByRole('heading', { level: 2, name: bodyTitle, exact: true })).toHaveCount(0)
}

/** 标题层级不跳级（设计规范 §3.2）：可见标题按文档顺序，每一个最多比前一个深一级 */
export async function expectHeadingsWithoutSkips(page: Page) {
  const levels = await page
    .locator('h1, h2, h3, h4, h5, h6')
    .evaluateAll((elements) =>
      elements
        .filter((element) => element.getClientRects().length > 0)
        .map((element) => Number(element.tagName.slice(1))),
    )
  const skips = levels.filter((level, index) => index > 0 && level > (levels[index - 1] ?? 0) + 1)
  expect(skips, `标题层级：${levels.join(' → ')}`).toEqual([])
}

function lookupMessage(kind: 'messages' | 'messages-admin', key: string, lang: string) {
  const root = new URL('../../../', import.meta.url)
  const dirs = [
    new URL(`apps/web/${kind}/${lang}/`, root),
    ...readdirSync(new URL('plugins/', root)).map(
      (plugin) => new URL(`plugins/${plugin}/${kind}/${lang}/`, root),
    ),
  ]
  for (const dir of dirs) {
    let files: string[]
    try {
      files = readdirSync(dir).filter((name) => name.endsWith('.json'))
    } catch {
      continue
    }
    for (const file of files) {
      const value = (
        JSON.parse(readFileSync(new URL(file, dir), 'utf8')) as Record<string, unknown>
      )[key]
      if (typeof value === 'string') return value
    }
  }
  return undefined
}

/**
 * 站点界面文案原文：从 apps/web 与各插件的 messages/<语言>/*.json 按文案键取值，与页面引用同一个键，文案改了用例不必跟着改。
 * 只用于不带参数的纯文本文案；默认取模板默认语言（e2e 浏览器未设偏好时页面按它渲染）。后台页面的文字用 adminMessage。
 */
export function message(key: string, locale?: string) {
  const lang = locale ?? templateConfig.i18n.defaultLocale
  const value = lookupMessage('messages', key, lang)
  if (value === undefined)
    throw new Error(`messages/${lang} 中没有纯文本文案 ${key}（后台页面的文字用 adminMessage）`)
  return value
}

/** 把文案里的 `{名}` 占位换成值：只用于只含简单占位、不含复数分支的文案（带 ICU 复数的先取对应分支的键）。 */
export function fillMessage(template: string, params: Record<string, string | number>) {
  return template.replace(/\{(\w+)\}/g, (whole, name: string) =>
    name in params ? String(params[name]) : whole,
  )
}

/**
 * 提交按钮旁的预计消耗原文（含读屏前缀）：整段精确匹配，「~2 credits」「~1–2 credits」不算按次 2 积分。
 * 由 chat_ui_estimate 与 chat_ui_credit_one/other 拼出；衍生项目换了输入区文案组合时改这里（升级说明 0.24.3）。
 */
export function exactCreditEstimate(count: number) {
  const unit = count === 1 ? 'chat_ui_credit_one' : 'chat_ui_credit_other'
  return `${message('chat_ui_estimate')}: ${fillMessage(message(unit), { count })}`
}

/**
 * 字段列表（dl）里某个字段的值：按字段名整格精确找到 dt，取紧随其后的 dd，不依赖标签和值的拼接方式。
 * 字段名传文案原文（adminMessage / message 取得）。
 */
export function detailValue(scope: Page | Locator, label: string) {
  return scope
    .locator('dl > * > dt, dl > dt')
    .filter({ hasText: new RegExp(`^\\s*${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`) })
    .locator('xpath=following-sibling::dd[1]')
}

/**
 * 后台界面文案原文：只查后台文案（apps/web 与各插件的 messages-admin，后台单独的中英文工程）。
 * 缺省取 en 是有意的：后台语言只看后台语言 Cookie 与浏览器语言，与站点默认语言无关；e2e 浏览器默认是英文
 * （en-US），所以站点默认中文时后台仍显示英文。用了别的浏览器语言或切换过后台语言时传对应的 locale。
 * 与站点同名的键（如 theme_light）不会取到站点文案。
 */
export function adminMessage(key: string, locale: 'en' | 'zh' = 'en') {
  const value = lookupMessage('messages-admin', key, locale)
  if (value === undefined) throw new Error(`messages-admin/${locale} 中没有纯文本文案 ${key}`)
  return value
}

/**
 * 后台导航（客户端导航）：点侧栏栏目，再点页内标签。栏目与标签都按后台文案键查找（缺省英文后台）。
 * 链接名可能带待处理数量，按开头匹配。
 */
export async function openAdminTab(page: Page, sectionKey: string, tabKey: string) {
  const startsWith = (key: string) =>
    new RegExp(`^${adminMessage(key).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\s*\\d+)?$`)
  await page
    .getByRole('navigation', { name: adminMessage('admin_admin_sections'), exact: true })
    .getByRole('link', { name: startsWith(sectionKey) })
    .click()
  await page
    .getByRole('navigation', {
      name: adminMessage('admin_nav_tabs').replace('{section}', adminMessage(sectionKey)),
      exact: true,
    })
    .getByRole('link', { name: startsWith(tabKey) })
    .click()
}

/**
 * 退款审核页：点开付款人那一行的「详情」面板（编号、金额与审核表单都在面板里），返回面板。
 * 详情按钮的可读名称含付款人邮箱；同一付款人只有一条申请时用这个。
 */
export async function openRefundDetails(page: Page, payerEmail: string) {
  // 在退款申请表格里找：刚从别的账务列表导航过来时，旧页面上同一付款人也有「详情」按钮
  await page
    .getByRole('table', { name: adminMessage('admin_refund_requests') })
    .getByRole('button', { name: payerEmail })
    .click()
  const panel = page.getByRole('dialog', { name: payerEmail })
  await expect(panel).toBeVisible()
  return panel
}

export const PASSWORD = 'correct-horse-battery'
export const APP_URL = /\/app\/u-[a-z0-9]+\/?$/
const env = loadEnv('worktree', fileURLToPath(new URL('../../../', import.meta.url)), '')
const require = createRequire(new URL('../../../packages/db/package.json', import.meta.url))
// Never fall back to a shared checkout database.
// jsonb 参数用 sql.json(x)：裸 postgres.js 客户端会把 JSON.stringify(x)::jsonb 再编码一次，存成 JSON 字符串。
// drizzle()/createDb() 会把所传客户端的 json 序列化改成直通，之后 sql.json 报错；需要 drizzle 时另开一个客户端。
export function fixtureDb() {
  if (!env.DATABASE_URL || !new URL(env.DATABASE_URL).pathname.startsWith('/saas_wt_'))
    throw new Error('E2E fixtures require an isolated worktree DATABASE_URL')
  const postgres = require('postgres') as (
    url: string,
    options: { max: number },
  ) => Database['$client']
  return postgres(env.DATABASE_URL, { max: 1 })
}
/**
 * 让本 worktree 的隔离库拒绝一切新连接并断开现有连接（模拟数据库不可达），返回恢复函数。
 * 用本地数据库容器的超级用户（infra/local/docker-compose.yml 的 postgres/postgres），可用 E2E_PG_SUPERUSER_URL 覆盖。
 */
export async function refuseDatabaseConnections() {
  if (!env.DATABASE_URL || !new URL(env.DATABASE_URL).pathname.startsWith('/saas_wt_'))
    throw new Error('Refusing connections requires an isolated worktree DATABASE_URL')
  const app = new URL(env.DATABASE_URL)
  const name = app.pathname.slice(1)
  const admin = new URL(
    env.E2E_PG_SUPERUSER_URL || 'postgres://postgres:postgres@localhost/postgres',
  )
  admin.host = app.host
  const postgres = require('postgres') as (
    url: string,
    options: { max: number },
  ) => Database['$client']
  const sql = postgres(admin.toString(), { max: 1 })
  await sql`alter database ${sql(name)} allow_connections false`
  await sql`select pg_terminate_backend(pid) from pg_stat_activity where datname = ${name}`
  return async () => {
    await sql`alter database ${sql(name)} allow_connections true`
    await sql.end()
  }
}
/** Paid-period fixture admits members without contacting a payment platform. */
export async function seedWorkspaceSeats(slug: string) {
  const sql = fixtureDb()
  try {
    const [workspace] = await sql`select id from organization where slug=${slug}`
    if (!workspace) throw new Error('Workspace fixture is missing')
    const planId = newId()
    const priceId = newId()
    await sql`insert into plan (id,key,name,type,credits,features,sort,active)
      values (${planId},${`e2e-seats-${planId}`},'E2E seats','subscription',0,
        ${sql.json({ ...DEFAULT_FREE_FEATURES, maxSeats: 5 })},1000,false)`
    await sql`insert into plan_price (id,plan_id,provider,provider_price_id,interval,amount,currency,active)
      values (${priceId},${planId},'stripe',${`e2e:${priceId}`},'month',0,'usd',false)`
    // A canceled subscription still carries its paid period; deletion needs no remote call.
    await sql`insert into subscription (id,workspace_id,plan_id,plan_price_id,provider,
      provider_subscription_id,status,current_period_start,current_period_end,
      cancel_at_period_end,canceled_at,last_event_at)
      values (${newId()},${workspace.id},${planId},${priceId},'stripe',${`e2e:${planId}`},
        'canceled',now(),now()+interval '1 day',true,now(),now())`
  } finally {
    await sql.end()
  }
}

/** Playwright 默认的断言超时；原先只等 URL 或文字的步骤，改为先等接口后，两步合计仍用这个预算 */
const DEFAULT_EXPECT_TIMEOUT = 5_000

/**
 * 点击提交，并在 `budget` 毫秒内等到认证接口的响应且状态为 200；返回所余时间，后续断言用它，
 * 点击之后的总等待与原先只等 URL 时相同。失败信息直接写明是接口返回了错误（状态与错误码，
 * 例如「sign-up 403 TURNSTILE_FAILED」）还是接口一直没有响应，而不是笼统的「停在原页面」。
 */
async function submitAuth(
  page: Page,
  label: string,
  endpoint: `/api/auth/${string}`,
  submit: () => Promise<unknown>,
  budget: number,
): Promise<{ response: Response; remaining: number }> {
  const responded = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' && new URL(response.url()).pathname === endpoint,
    { timeout: 0 },
  )
  // 超出预算抛错后页面关闭，这个等待会随之失败；这里接住，免得成为未处理的拒绝
  responded.catch(() => undefined)
  await submit()
  const started = Date.now()
  let timer: ReturnType<typeof setTimeout> | undefined
  const response = await Promise.race([
    responded,
    new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), budget)
    }),
  ]).finally(() => clearTimeout(timer))
  if (!response)
    throw new Error(
      `${label} 无响应：提交后 ${budget} ms 内 POST ${endpoint} 没有返回（dev 服务器日志：${serverLogPath()}）`,
    )
  if (response.status() !== 200) {
    const body = (await response.json().catch(() => ({}))) as { code?: unknown; message?: unknown }
    throw new Error(
      `${label} ${response.status()} ${String(body.code ?? '')}: ${String(body.message ?? '')}（POST ${endpoint}）`,
    )
  }
  return { response, remaining: Math.max(budget - (Date.now() - started), 1) }
}

/**
 * 经应用区右上角 / 侧边栏底部的个人菜单退出登录（两种布局共用 account-menu.tsx），按页面真实点击。
 * 核对：退出接口成功、进入登录页、会话 Cookie 与会话缓存 Cookie（含分片）都被清掉；
 * 再把退出前的完整 Cookie（会话令牌 + 签名会话缓存）原样放回：应用页面回到登录页，改资料接口返回 401。
 * 只读的 get-session 在签名缓存有效期（5 分钟）内仍可能返回旧用户，这是 Better Auth Cookie 缓存的边界，
 * 不在这里断言（docs/04-auth-and-tenancy.md「吊销不是即时的」）。
 * 曾经顶部布局没有退出入口，而测试用接口代替点击，前台无法退出没被发现。
 */
export async function signOutFromAccountMenu(page: Page, name: string) {
  await hydrated(page)
  const context = page.context()
  const sessionCookie = /session_(token|data)(\.\d+)?$/
  const before = (await context.cookies()).filter((cookie) => sessionCookie.test(cookie.name))
  if (!before.some((cookie) => cookie.name.endsWith('session_token')))
    throw new Error('退出前没有会话 Cookie')
  await page
    .getByRole('button', {
      name: message('app_shell_account_menu').replace('{name}', name),
      exact: true,
    })
    .click()
  const response = page.waitForResponse(
    (res) => new URL(res.url()).pathname === '/api/auth/sign-out',
  )
  await page.getByRole('menuitem', { name: message('app_shell_sign_out'), exact: true }).click()
  expect((await response).ok()).toBe(true)
  await expect(page).toHaveURL(/\/login(?:\?|$)/)
  const left = (await context.cookies()).filter((cookie) => sessionCookie.test(cookie.name))
  expect(left.map((cookie) => cookie.name)).toEqual([])
  await context.addCookies(before)
  try {
    // 先测写入：应用页面的跳转响应可能顺带清掉放回的 Cookie
    const write = await page.request.post('/api/auth/update-user', {
      headers: { origin: new URL(page.url()).origin },
      data: { name: 'Stale cookie write' },
    })
    expect(write.status()).toBe(401)
    await context.addCookies(before)
    await page.goto('/app')
    await expect(page).toHaveURL(/\/login(?:\?|$)/)
  } finally {
    for (const cookie of before) await context.clearCookies({ name: cookie.name })
  }
}

export async function register(page: Page, email: string, name = 'Workspace Owner') {
  await page.goto('/register')
  const form = page.getByRole('form', { name: 'Create an account' })
  await form.getByLabel('Name', { exact: true }).fill(name)
  await form.getByLabel('Email', { exact: true }).fill(email)
  await form.getByLabel('Password', { exact: true }).fill(PASSWORD)
  // 先等注册接口返回 200，再等整页跳到 /app，合计仍是点击后 15 秒。
  // 此前这里的注释说「停在 /register」是注册已成功、只是跳转未完成，调查结论相反：失败的两次注册都没有成功——
  // dev 服务器经本机代理真实请求 Turnstile siteverify，代理拨号超时时注册返回 403 TURNSTILE_FAILED，
  // 连接挂起时注册请求一直不返回；成功的注册从响应到进入 /app 最多 0.8 秒。现在主 e2e 在 Worker 内拦截
  // siteverify（siteverify-fixture.ts）。调查报告：~/.claude/codex-specs/saas-template/investigate/e2e-register-load-report.md
  const { remaining } = await submitAuth(
    page,
    'sign-up',
    '/api/auth/sign-up/email',
    () => form.getByRole('button', { name: 'Create account' }).click(),
    15_000,
  )
  await expect(page).toHaveURL(APP_URL, { timeout: remaining })
}
export async function login(page: Page, email: string, path = '/login') {
  await page.goto(path)
  const form = page.getByRole('form', { name: 'Sign in with password' })
  await form.getByLabel('Email', { exact: true }).fill(email)
  await form.getByLabel('Password', { exact: true }).fill(PASSWORD)
  const { remaining } = await submitAuth(
    page,
    'sign-in',
    '/api/auth/sign-in/email',
    () => form.getByRole('button', { name: 'Sign in', exact: true }).click(),
    DEFAULT_EXPECT_TIMEOUT,
  )
  await expect(page).not.toHaveURL(/\/login(?:\?|$)/, { timeout: remaining })
}
/**
 * Local workerd honors this header; separate simulated clients retain real 10/min limits.
 * 每次取文档地址段里一个独立的 IPv6 /64：同网络注册赠送份数按 /64（IPv4 按 /24）计，
 * 共用一段会让反复运行的用例互相占满名额。
 */
export async function simulateClientIp(page: Page) {
  const [a, b] = crypto.getRandomValues(new Uint16Array(2))
  await page.context().setExtraHTTPHeaders({
    'cf-connecting-ip': `2001:db8:${a?.toString(16)}:${b?.toString(16)}::1`,
  })
}

export async function verifyInvitation(
  page: Page,
  email: string,
  id: string,
  workspaceName: string,
) {
  await expect(page.getByText(workspaceName, { exact: false })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Accept invitation', exact: true })).toHaveCount(0)
  const { response, remaining } = await submitAuth(
    page,
    'send-verification-email',
    '/api/auth/send-verification-email',
    () => page.getByRole('button', { name: 'Send verification email' }).click(),
    DEFAULT_EXPECT_TIMEOUT,
  )
  expect(response.request().postDataJSON()).toEqual({
    email,
    callbackURL: `/accept-invitation?id=${id}`,
  })
  await expect(
    page.getByText('Verification email sent. Check your inbox and open the link.'),
  ).toBeVisible({ timeout: remaining })
  await page.goto(await emailLink(email))
  await expect(page).toHaveURL(new RegExp(`/accept-invitation\\?id=${id}$`))
  await expect(
    page.getByText(
      message('auth_you_are_invited_to_as')
        .replace('{workspace}', workspaceName)
        .split('{role}')[0] ?? '',
    ),
  ).toBeVisible()
}

export async function loginOtp(page: Page, email: string, path = '/login') {
  await page.goto(path)
  await page.getByRole('button', { name: 'Sign in with email code' }).click()
  await page.getByLabel('Email', { exact: true }).fill(email)
  const sent = await submitAuth(
    page,
    'send-verification-otp',
    '/api/auth/email-otp/send-verification-otp',
    () => page.getByRole('button', { name: 'Send code' }).click(),
    DEFAULT_EXPECT_TIMEOUT,
  )
  await expect(page.getByLabel('Verification code')).toBeVisible({ timeout: sent.remaining })
  await page.getByLabel('Verification code').fill(await emailCode(email))
  const { remaining } = await submitAuth(
    page,
    'sign-in email-otp',
    '/api/auth/sign-in/email-otp',
    () => page.getByRole('button', { name: 'Sign in', exact: true }).click(),
    DEFAULT_EXPECT_TIMEOUT,
  )
  await expect(page).not.toHaveURL(/\/login(?:\?|$)/, { timeout: remaining })
}
/**
 * 本 checkout 的 dev 服务器日志（server-log.ts；显式设置 E2E_AUTH_LOG 时为设置的值）。dev 服务器可能给
 * `console.log` 输出上色（util.inspect colors、FORCE_COLOR），匹配前一律去掉 ANSI 序列。
 */
function serverLog() {
  return stripVTControlCharacters(readFileSync(serverLogPath(), 'utf8'))
}

/** Auth emails printed by the local-development logger. */
function authEmails() {
  return serverLog().match(/\[dev\] auth email \{[\s\S]*?\n\}/g) ?? []
}

/**
 * Worker 内 siteverify 拦截（siteverify-worker.ts）至今作答的结果，按时间顺序：
 * 普通令牌为 `success` 布尔值，分支令牌为分支名（如 `'network'`）。
 */
export function siteverifyFixtureResults(): (boolean | SiteverifyBranch)[] {
  return [...serverLog().matchAll(/\[e2e\] siteverify fixture (\{.*\})/g)].map((match) => {
    const entry = JSON.parse(match[1] ?? '{}') as { success?: boolean; branch?: SiteverifyBranch }
    return entry.branch ?? entry.success ?? false
  })
}

/** Consume only the existing local-development email logger, never forge a token. */
export async function emailLink(email: string, type = 'verify-email') {
  let link = ''
  await expect
    .poll(() => {
      const message = authEmails().findLast(
        (entry) => entry.includes(email) && entry.includes(type),
      )
      link = message?.match(/url: ['"]([^'"]+)['"]/)?.[1] ?? ''
      return link
    })
    .not.toBe('')
  return link
}

/**
 * Marks every current session of an admin as re-verified (admin_step_up), for specs that exercise
 * sensitive admin actions but not the step-up dialog itself (admin-step-up.spec.ts covers that).
 */
export async function grantStepUp(sql: Database['$client'], userId: string) {
  await sql`insert into admin_step_up (session_id, user_id, method, verified_at, expires_at)
    select id, user_id, 'password', now(), now() + interval '60 minutes' from session where user_id=${userId}
    on conflict (session_id) do update set verified_at=excluded.verified_at, expires_at=excluded.expires_at`
}

/** Admin step-up email code from the local-development email logger. */
export async function stepUpCode(email: string, after = 0) {
  let code = ''
  await expect
    .poll(() => {
      const message = authEmails()
        .slice(after)
        .findLast((entry) => entry.includes(email) && entry.includes('admin-step-up-code'))
      code = message?.match(/otp: ['"](\d{6})['"]/)?.[1] ?? ''
      return code
    })
    .not.toBe('')
  return code
}

/** Number of logged auth emails so far; pass to stepUpCode to ignore earlier codes. */
export const authEmailCount = () => authEmails().length

export async function emailCode(email: string) {
  let code = ''
  await expect
    .poll(() => {
      const message = authEmails().findLast(
        (entry) => entry.includes(email) && entry.includes('otp'),
      )
      code = message?.match(/otp: ['"](\d{6})['"]/)?.[1] ?? ''
      return code
    })
    .not.toBe('')
  return code
}

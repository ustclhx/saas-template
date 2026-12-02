import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { stripVTControlCharacters } from 'node:util'
import { expect, type Page } from '@playwright/test'
import type { Database } from '@saas/db'
import { DEFAULT_FREE_FEATURES } from '@saas/entitlements'
import { newId } from '@saas/shared'
import { loadEnv } from 'vite'
import templateConfig from '../../../template.config.ts'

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

export async function register(page: Page, email: string, name = 'Workspace Owner') {
  await page.goto('/register')
  const form = page.getByRole('form', { name: 'Create an account' })
  await form.getByLabel('Name', { exact: true }).fill(name)
  await form.getByLabel('Email', { exact: true }).fill(email)
  await form.getByLabel('Password', { exact: true }).fill(PASSWORD)
  await form.getByRole('button', { name: 'Create account' }).click()
  // 注册接口要做密码哈希并创建个人空间，成功后再整页加载 /app；dev server 在并行负载下
  // 常超过默认 5 秒，此前表现为「停在 /register」，实际注册已成功、只是跳转尚未完成
  await expect(page).toHaveURL(APP_URL, { timeout: 15_000 })
}
export async function login(page: Page, email: string, path = '/login') {
  await page.goto(path)
  const form = page.getByRole('form', { name: 'Sign in with password' })
  await form.getByLabel('Email', { exact: true }).fill(email)
  await form.getByLabel('Password', { exact: true }).fill(PASSWORD)
  await form.getByRole('button', { name: 'Sign in', exact: true }).click()
  await expect(page).not.toHaveURL(/\/login(?:\?|$)/)
}
/** Local workerd honors this header; separate simulated clients retain real 10/min limits. */
export async function simulateClientIp(page: Page) {
  await page.context().setExtraHTTPHeaders({
    'cf-connecting-ip': `192.0.2.${1 + Math.floor(Math.random() * 254)}`,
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
  const request = page.waitForRequest('**/api/auth/send-verification-email')
  await page.getByRole('button', { name: 'Send verification email' }).click()
  expect((await request).postDataJSON()).toEqual({
    email,
    callbackURL: `/accept-invitation?id=${id}`,
  })
  await expect(
    page.getByText('Verification email sent. Check your inbox and open the link.'),
  ).toBeVisible()
  await page.goto(await emailLink(email))
  await expect(page).toHaveURL(new RegExp(`/accept-invitation\\?id=${id}$`))
  await expect(
    page.getByText(`You are invited to ${workspaceName}`, { exact: false }),
  ).toBeVisible()
}

export async function loginOtp(page: Page, email: string, path = '/login') {
  await page.goto(path)
  await page.getByRole('button', { name: 'Sign in with email code' }).click()
  await page.getByLabel('Email', { exact: true }).fill(email)
  await page.getByRole('button', { name: 'Send code' }).click()
  await expect(page.getByLabel('Verification code')).toBeVisible()
  await page.getByLabel('Verification code').fill(await emailCode(email))
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await expect(page).not.toHaveURL(/\/login(?:\?|$)/)
}
/**
 * Auth emails printed by the local-development logger. The dev server may colorize
 * `console.log` output (util.inspect colors, FORCE_COLOR), so ANSI sequences are stripped
 * before matching regardless of the environment.
 */
function authEmails() {
  const log = readFileSync(process.env.E2E_AUTH_LOG ?? '/tmp/p1-phase-e2e-auth.log', 'utf8')
  return stripVTControlCharacters(log).match(/\[dev\] auth email \{[\s\S]*?\n\}/g) ?? []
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

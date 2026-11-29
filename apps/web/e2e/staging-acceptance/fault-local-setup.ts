import { readFileSync } from 'node:fs'
import { parseEnv } from 'node:util'
import { chromium } from '@playwright/test'
import { grant } from '@saas/credits'
import { createDb } from '@saas/db'
import { DEFAULT_FREE_FEATURES } from '@saas/entitlements'
import { newId } from '@saas/shared'
import templateConfig from '../../../../template.config.ts'
import { simulateClientIp } from '../fixtures.ts'
import { stubTurnstile } from '../turnstile.ts'
import { ALL_FAULT_SCENARIOS } from './fault-definitions.ts'
import { ACCEPTANCE_MODELS, PROVIDER_MEDIA_MODELS } from './models.ts'

export default async function setup() {
  if (process.env.STAGING_ACCEPTANCE_LOCAL !== '1') throw new Error('Local-only fault setup')
  const worktree = parseEnv(
    readFileSync(new URL('../../../../.env.worktree', import.meta.url), 'utf8'),
  )
  const url = new URL(worktree.DATABASE_URL ?? 'http://missing')
  if (
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    !/^\/saas_wt_[a-zA-Z0-9_-]+$/.test(url.pathname)
  )
    throw new Error('Fault setup requires an isolated loopback database')
  const db = createDb({ connectionString: url.toString() })
  const sql = db.$client
  const browser = await chromium.launch()
  let teardown: (() => Promise<void>) | undefined
  const register = async (email: string, password: string, name: string) => {
    const [existing] = await sql`select id from "user" where email=${email}`
    if (existing) return
    const page = await browser.newPage({ baseURL: process.env.STAGING_URL ?? '' })
    await simulateClientIp(page)
    await stubTurnstile(page)
    await page.goto('/register')
    const form = page.getByRole('form', { name: 'Create an account' })
    await form.getByLabel('Name', { exact: true }).fill(name)
    await form.getByLabel('Email', { exact: true }).fill(email)
    await form.getByLabel('Password', { exact: true }).fill(password)
    await form.getByRole('button', { name: 'Create account' }).click()
    await page.waitForURL(/\/app\/u-[a-z0-9]+\/?$/)
    await page.close()
  }
  /** 只给隔离库中的指定空间授予有效期权益与测试积分，不接触免费套餐与模型表。 */
  const entitle = async (email: string, key: string, models: readonly string[]) => {
    const [workspace] =
      await sql`select m.organization_id as id from member m join "user" u on u.id=m.user_id where u.email=${email} and m.role='owner' limit 1`
    if (!workspace) throw new Error('Missing local acceptance workspace')
    const features = { ...DEFAULT_FREE_FEATURES, models }
    await sql`insert into plan(id,key,name,type,credits,features,sort,active)
      values(${newId()},${key},'Local fault acceptance','subscription',0,${JSON.stringify(features)}::jsonb,1000,false)
      on conflict(key) do update set features=excluded.features`
    const [plan] = await sql`select id from plan where key=${key}`
    if (!plan) throw new Error('Missing local fault plan')
    await sql`insert into plan_price(id,plan_id,provider,provider_price_id,interval,amount,currency,active)
      values(${newId()},${plan.id},'stripe',${key},'month',0,'usd',false)
      on conflict(provider,provider_price_id) do nothing`
    const [price] =
      await sql`select id from plan_price where provider='stripe' and provider_price_id=${key}`
    if (!price) throw new Error('Missing local fault price')
    await sql`insert into subscription(id,workspace_id,plan_id,plan_price_id,provider,provider_subscription_id,status,current_period_start,current_period_end,cancel_at_period_end,canceled_at,last_event_at)
      values(${newId()},${workspace.id},${plan.id},${price.id},'stripe',${key},'canceled',now(),now()+interval '1 day',true,now(),now())
      on conflict(provider,provider_subscription_id) do update set current_period_end=now()+interval '1 day'`
    await grant(db, {
      workspaceId: String(workspace.id),
      source: 'promo',
      sourceRef: key,
      amount: 100,
    })
  }
  try {
    const email = process.env.STAGING_ADMIN_EMAIL ?? ''
    const password = process.env.STAGING_ADMIN_PASSWORD ?? ''
    if (!email || !password) throw new Error('Missing local administrator credentials')
    await register(email, password, 'Local fault acceptance')
    await sql`update "user" set role='admin' where email=${email}`
    // 与 staging 一致：运行时设置 ai.mediaProviders 显式启用四家（本地均为假上游）。
    // 「备用全部不可用」场景经后台设置页临时移除 kie，结束时恢复为这里的值。
    // 隔离库与集成测试共用，套件结束时由返回的 teardown 恢复原值（原先没有则删除）。
    if (templateConfig.plugins.media) {
      const [previous] = await sql`select value from setting where key='ai.mediaProviders'`
      await sql`insert into setting(id,key,value)
        values(${newId()},'ai.mediaProviders',${JSON.stringify(['fal', 'workers-ai', 'replicate', 'kie'])}::jsonb)
        on conflict(key) do update set value=excluded.value`
      teardown = async () => {
        const restore = createDb({ connectionString: url.toString() }).$client
        try {
          if (previous)
            await restore`update setting set value=${JSON.stringify(previous.value)}::jsonb where key='ai.mediaProviders'`
          else await restore`delete from setting where key='ai.mediaProviders'`
        } finally {
          await restore.end()
        }
      }
    }
    const run = process.env.STAGING_ACCEPTANCE_RUN_ID
    await entitle(
      email,
      `fault-local:${run}`,
      ALL_FAULT_SCENARIOS.map((model) => model.key),
    )
    // 8.2 本地入口的普通验收用户（provider-media.local.config.ts）。
    const userEmail = process.env.STAGING_USER_EMAIL ?? ''
    const userPassword = process.env.STAGING_USER_PASSWORD ?? ''
    if (userEmail && userPassword) {
      await register(userEmail, userPassword, 'Staging acceptance ordinary user')
      await entitle(
        userEmail,
        `fault-local-user:${run}`,
        [...ACCEPTANCE_MODELS, ...PROVIDER_MEDIA_MODELS].map((model) => model.key),
      )
    }
  } finally {
    await browser.close()
    await sql.end()
  }
  // Playwright 把 globalSetup 返回的函数作为 teardown 执行。
  return teardown
}

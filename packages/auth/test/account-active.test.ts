import { env } from 'cloudflare:workers'
import { defineTemplateConfig } from '@saas/config'
import { createDb } from '@saas/db'
import { createCloudflareKv } from '@saas/platform/cloudflare'
import { newId } from '@saas/shared'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { createAuth } from '../src/auth.ts'
import type { AuthEmail } from '../src/email.ts'
import { APP_URL, app, cookieHeader, signUpBody, testEnv, testUsers } from './helpers.ts'

// 登录、注册、验证邮箱后通知哪些账号（account-active.ts）；补建空间与发放在 apps/web/test/signup-bonus.test.ts。

const users = testUsers('account-active')
afterAll(() => users.cleanup())
beforeEach(() => users.start())

function setup() {
  const db = createDb(env.HYPERDRIVE)
  const sent: AuthEmail[] = []
  const active: string[] = []
  const auth = createAuth(testEnv, db, {
    cache: createCloudflareKv(env.CACHE),
    config: defineTemplateConfig({ app, auth: { turnstile: false } }),
    sendEmail: async (message) => {
      sent.push(message)
    },
    onAccountActive: ({ id }) => active.push(id),
  })
  const post = (path: string, body: unknown, cookie?: string) =>
    auth.handler(
      new Request(`${APP_URL}/api/auth${path}`, {
        method: 'POST',
        headers: {
          origin: APP_URL,
          'content-type': 'application/json',
          ...(cookie ? { cookie } : {}),
        },
        body: JSON.stringify(body),
      }),
    )
  return { auth, db, sent, active, post }
}

describe('账号可用通知', () => {
  it('点开验证链接时通知，标记处理完后不再通知', async () => {
    const s = setup()
    const address = users.email('verified')
    const signup = await s.post('/sign-up/email', signUpBody(address))
    expect(signup.status).toBe(200)
    const [account] = await s.db.$client<
      { id: string; signup_bonus_auto_eligible: boolean }[]
    >`select id, signup_bonus_auto_eligible from "user" where email = ${address}`
    if (!account) throw new Error('注册的账号不存在')
    expect(account.signup_bonus_auto_eligible).toBe(true)
    // 接口不返回内部标记
    expect(await signup.text()).not.toContain('signupBonusAutoEligible')

    await s.post('/send-verification-email', { email: address }, cookieHeader(signup))
    const mail = s.sent.find((m) => m.type === 'verify-email')
    if (mail?.type !== 'verify-email') throw new Error('没有收到验证邮件')
    s.active.length = 0
    expect((await s.auth.handler(new Request(mail.url))).status).toBe(302)
    expect(new Set(s.active)).toEqual(new Set([account.id]))

    s.active.length = 0
    await s.db
      .$client`update "user" set signup_bonus_auto_eligible = false where id = ${account.id}`
    const { password } = signUpBody(address)
    expect((await s.post('/sign-in/email', { email: address, password })).status).toBe(200)
    expect(s.active).toEqual([])
  })

  it('第三方登录首次注册：邮箱已验证才通知', async () => {
    const s = setup()
    const context = await s.auth.$context
    const create = (name: string, emailVerified: boolean) =>
      context.internalAdapter.createOAuthUser(
        { email: users.email(name), name: 'OAuth', emailVerified },
        { providerId: 'google', accountId: newId() },
      )
    const verified = await create('oauth', true)
    expect(s.active).toEqual([verified.user.id])
    await create('oauth-unverified', false)
    expect(s.active).toEqual([verified.user.id])
  })

  it('注册请求不能自己写标记', async () => {
    const s = setup()
    const address = users.email('input')
    await s.post('/sign-up/email', { ...signUpBody(address), signupBonusAutoEligible: false })
    const rows = await s.db.$client<
      { signup_bonus_auto_eligible: boolean }[]
    >`select signup_bonus_auto_eligible from "user" where email = ${address}`
    // 整个请求被拒绝，或忽略该字段
    for (const row of rows) expect(row.signup_bonus_auto_eligible).toBe(true)
  })
})

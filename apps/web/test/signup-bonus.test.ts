import { type AuthEmail, parseAuthEnv } from '@saas/auth'
import type { Database } from '@saas/db'
import { newId, SIGNUP_BONUS_DOMAIN_BLACKLIST_KEY } from '@saas/shared'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../src/server/template-config.ts', async () => {
  const { defineTemplateConfig } = await import('@saas/config')
  return {
    templateConfig: defineTemplateConfig({
      app: { name: 'T', url: 'http://localhost:3000', supportEmail: 'help@example.test' },
      auth: {
        turnstile: false,
        emailPassword: true,
        emailOtp: true,
        magicLink: true,
        twoFactor: true,
        requireEmailVerification: false,
      },
      credits: { enabled: true },
      billing: { signupBonusCredits: 100 },
    }),
  }
})

import { executeAdminAuthAction } from '../src/features/admin/impersonation.server.ts'
import { handleAuthRequest } from '../src/features/admin/impersonation-http.ts'
import { createWebAuth } from '../src/server/auth.ts'
import type { WebRuntime } from '../src/server/runtime.ts'
import { claimSignupBonusFor, settleAfterAuth } from '../src/server/signup-bonus.ts'
import { templateConfig } from '../src/server/template-config.ts'
import { adminCache, createAdminTestDb, rateLimiter } from './admin-test-resources.ts'

// 登录后补建个人空间、发放注册赠送的全流程：真实认证接口 + 真实数据库，只有发信是假实现。
// 规则本身（限额、黑名单、并发计数）的用例在 packages/billing/src/signup.postgres.test.ts。

const ORIGIN = 'http://localhost:3000'
const SECRET = 'test-secret-0123456789-abcdefghijklmnopqrstuvwxyz'
const PASSWORD = 'correct-horse-battery'
const BONUS = templateConfig.billing.signupBonusCredits
const domain = `${newId()}.signup-bonus.example`
const config = {
  APP_URL: ORIGIN,
  BETTER_AUTH_SECRET: SECRET,
  GOOGLE_CLIENT_ID: 'test',
  GOOGLE_CLIENT_SECRET: 'test',
  GITHUB_CLIENT_ID: 'test',
  GITHUB_CLIENT_SECRET: 'test',
}
const db = createAdminTestDb()
const sql = db.$client
const KEYS = [SIGNUP_BONUS_DOMAIN_BLACKLIST_KEY, 'billing.signupBonusPerNetwork']
const address = () => `u-${newId()}@${domain}`
/** 每次一个独立网段，用例之间互不占名额 */
const network = () => `2001:db8:${newId().slice(-4)}:${newId().slice(-4)}::1`

const originalSettings = await sql`select id, key, value from setting where key in ${sql(KEYS)}`
const clearSettings = () => sql`delete from setting where key in ${sql(KEYS)}`
beforeEach(async () => {
  await clearSettings()
})
afterEach(() => vi.restoreAllMocks())
afterAll(async () => {
  await clearSettings()
  for (const row of originalSettings)
    await sql`insert into setting (id, key, value) values (${row.id}, ${row.key}, ${JSON.stringify(row.value)}::text::jsonb)`
  const ids = (
    await sql<{ id: string }[]>`select id from "user" where email like ${`%@${domain}`}`
  ).map((row) => row.id)
  if (ids.length > 0) {
    const migrator = createAdminTestDb('migrator').$client
    await migrator`delete from audit_log where actor_user_id in ${sql(ids)} or target_id in ${sql(ids)} or workspace_id in ${sql(ids)}`
    await migrator`delete from credit_ledger where workspace_id in ${sql(ids)}`
    await migrator`delete from credit_grant where workspace_id in ${sql(ids)}`
    await sql`delete from signup_bonus_ip_claim where user_id in ${sql(ids)}`
    await sql`delete from two_factor where user_id in ${sql(ids)}`
    await sql`delete from session where user_id in ${sql(ids)}`
    await sql`delete from account where user_id in ${sql(ids)}`
    await sql`delete from member where user_id in ${sql(ids)}`
    await migrator`delete from organization where id in ${sql(ids)}`
    await sql`delete from "user" where id in ${sql(ids)}`
  }
  await sql`delete from verification where identifier like ${`%@${domain}%`}`
})

function client(clientIp: string | null = network(), database: Database = db) {
  const sent: AuthEmail[] = []
  const background: Promise<unknown>[] = []
  const create = () =>
    createWebAuth(config, database, {
      cache: adminCache,
      rateLimiter,
      clientIp,
      background: { waitUntil: (promise) => void background.push(promise) },
      sendEmail: async (message) => void sent.push(message),
    })
  // 与生产一致：每个请求一个认证实例
  const send = (path: string, body: unknown, cookie = '') =>
    create().handler(
      new Request(`${ORIGIN}/api/auth${path}`, {
        method: 'POST',
        headers: { origin: ORIGIN, 'content-type': 'application/json', ...(cookie && { cookie }) },
        body: JSON.stringify(body),
      }),
    )
  const open = (url: string) => create().handler(new Request(url))
  const last = <T extends AuthEmail['type']>(type: T) => {
    const mail = sent.findLast((message) => message.type === type)
    if (!mail) throw new Error(`没有收到 ${type} 邮件`)
    return mail as Extract<AuthEmail, { type: T }>
  }
  return {
    background,
    create,
    last,
    open,
    send,
    signUp: (email: string) =>
      send('/sign-up/email', { email, password: PASSWORD, name: 'Bonus fixture' }),
    signIn: (email: string) => send('/sign-in/email', { email, password: PASSWORD }),
    async otp(email: string) {
      await send('/email-otp/send-verification-otp', { email, type: 'sign-in' })
      return send('/sign-in/email-otp', { email, otp: last('otp').otp })
    },
    async magicLink(email: string) {
      await send('/sign-in/magic-link', { email, callbackURL: '/app' })
      return open(last('magic-link').url)
    },
  }
}

const cookies = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ')
const signedIn = (response: Response) =>
  /session_token=[^;\s]/.test(response.headers.getSetCookie().join('\n'))

async function state(email: string) {
  const [account] = await sql<{ id: string; verified: boolean; eligible: boolean }[]>`
    select id, email_verified verified, signup_bonus_auto_eligible eligible
    from "user" where email = ${email}`
  if (!account) throw new Error('账号不存在')
  const [row] = await sql<
    { workspaces: number; grants: number; credits: number; claims: number }[]
  >`
    select
      (select count(*)::int from organization where id = ${account.id}) workspaces,
      (select count(*)::int from credit_grant where workspace_id = ${account.id} and source = 'signup') grants,
      (select coalesce(sum(amount), 0)::int from credit_grant where workspace_id = ${account.id} and source = 'signup') credits,
      (select count(*)::int from signup_bonus_ip_claim where user_id = ${account.id}) claims`
  return { ...account, ...row }
}
const received = { verified: true, eligible: false, workspaces: 1, grants: 1, credits: BONUS }

/** 真实会出现的发放失败：设置表里的黑名单格式坏了，发放事务抛错 */
const breakGrant = () =>
  sql`insert into setting (id, key, value) values (${newId()}, ${SIGNUP_BONUS_DOMAIN_BLACKLIST_KEY}, '"bad"'::jsonb)`

/** 已验证、带待补发标记的账号，可以没有个人空间（第三方登录首次注册中断后的状态） */
async function insertUser(options: { workspace?: boolean; eligible?: boolean } = {}) {
  const { workspace = false, eligible = true } = options
  const email = address()
  const signup = await client().signUp(email)
  const { user } = (await signup.json()) as { user: { id: string } }
  await sql`update "user" set email_verified = true, signup_bonus_auto_eligible = ${eligible} where id = ${user.id}`
  if (!workspace) {
    await sql`delete from session where user_id = ${user.id}`
    await sql`delete from member where user_id = ${user.id}`
    await sql`delete from organization where id = ${user.id}`
  }
  return { id: user.id, email }
}

/** 验证器此刻显示的 6 位数字（RFC 6238，30 秒、SHA-1）；密钥是 Base32 */
async function totp(secret: string) {
  const bits = [...secret.replace(/=+$/, '')]
    .map((char) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(char).toString(2).padStart(5, '0'))
    .join('')
  const raw = Uint8Array.from(bits.match(/.{8}/g) ?? [], (byte) => Number.parseInt(byte, 2))
  const key = await crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-1' }, false, [
    'sign',
  ])
  const counter = new DataView(new ArrayBuffer(8))
  counter.setBigUint64(0, BigInt(Math.floor(Date.now() / 30_000)))
  const digest = new DataView(await crypto.subtle.sign('HMAC', key, counter))
  const code = (digest.getUint32(digest.getUint8(19) & 15) & 0x7fffffff) % 1_000_000
  return String(code).padStart(6, '0')
}

describe('每种登录方式都会到账一次', () => {
  it('验证码、魔法链接直接注册', async () => {
    for (const how of ['otp', 'magicLink'] as const) {
      const email = address()
      const c = client()
      expect(signedIn(await c[how](email))).toBe(true)
      expect(await state(email)).toMatchObject({ ...received, claims: 1 })
      await c[how](email)
      expect(await state(email)).toMatchObject({ ...received, claims: 1 })
    }
  })

  it('密码注册未验证时不发，之后点验证链接到账', async () => {
    const email = address()
    const c = client()
    const signup = await c.signUp(email)
    expect(await state(email)).toMatchObject({ verified: false, eligible: true, grants: 0 })
    await c.send('/send-verification-email', { email, callbackURL: '/account' }, cookies(signup))
    const url = c.last('verify-email').url
    expect((await c.open(url)).status).toBe(302)
    expect(await state(email)).toMatchObject(received)
    await c.open(url)
    expect(await state(email)).toMatchObject(received)
  })

  it('密码注册未验证，之后改用验证码或魔法链接登录', async () => {
    for (const how of ['otp', 'magicLink'] as const) {
      const email = address()
      const c = client()
      await c.signUp(email)
      await c[how](email)
      expect(await state(email)).toMatchObject(received)
    }
  })

  it('只用验证码确认邮箱、不经登录接口', async () => {
    const email = address()
    const c = client()
    await c.signUp(email)
    await c.send('/email-otp/send-verification-otp', { email, type: 'email-verification' })
    const response = await c.send('/email-otp/verify-email', { email, otp: c.last('otp').otp })
    expect(response.status).toBe(200)
    expect(await state(email)).toMatchObject(received)
  })

  it('两步验证：第一步不触发，第二步通过后到账', async () => {
    const { id, email } = await insertUser({ workspace: true })
    const c = client()
    // 开启两步验证的过程会登录，先收起标记，完成后再放回
    await sql`update "user" set signup_bonus_auto_eligible = false where id = ${id}`
    const session = cookies(await c.signIn(email))
    const enabled = (await (
      await c.send('/two-factor/enable', { password: PASSWORD }, session)
    ).json()) as { totpURI: string }
    const secret = new URL(enabled.totpURI).searchParams.get('secret') ?? ''
    const verified = await c.send('/two-factor/verify-totp', { code: await totp(secret) }, session)
    expect(verified.status).toBe(200)
    await sql`update "user" set signup_bonus_auto_eligible = true where id = ${id}`

    const first = await c.signIn(email)
    expect(await first.json()).toMatchObject({ twoFactorRedirect: true })
    expect(await state(email)).toMatchObject({ eligible: true, grants: 0 })
    const second = await c.send(
      '/two-factor/verify-totp',
      { code: await totp(secret) },
      cookies(first),
    )
    expect(second.status).toBe(200)
    expect(await state(email)).toMatchObject(received)
  })
})

describe('处理出错不影响登录，下次登录补上', () => {
  it('发放出错：登录照常，日志不带用户信息，修好后再登录到账', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const email = address()
    const c = client()
    await breakGrant()
    expect(signedIn(await c.otp(email))).toBe(true)
    expect(await state(email)).toMatchObject({ eligible: true, workspaces: 1, grants: 0 })
    const logged = error.mock.calls.flat().map(String).join('\n')
    expect(logged).toContain('auth.account_settle_failed')
    expect(logged).not.toContain(email)
    await clearSettings()
    await c.otp(email)
    expect(await state(email)).toMatchObject(received)
  })

  it('只有账号、没有个人空间：下次登录补一个空间、发一份，第三次不变', async () => {
    const { email } = await insertUser()
    const c = client()
    expect(signedIn(await c.signIn(email))).toBe(true)
    expect(await state(email)).toMatchObject({ ...received, claims: 1 })
    await c.signIn(email)
    expect(await state(email)).toMatchObject({ ...received, claims: 1 })
  })

  it('空间后来由页面补建过：再登录仍会到账', async () => {
    const { email } = await insertUser({ workspace: true })
    await client().signIn(email)
    expect(await state(email)).toMatchObject(received)
  })

  it('同一账号同时登录两次、同时手动领取，只建一个空间、只发一份', async () => {
    const { id, email } = await insertUser()
    const c = client()
    const manual = () =>
      claimSignupBonusFor({ db, userId: id, clientIp: network(), secret: SECRET })
    const [first, second] = await Promise.all([c.signIn(email), c.signIn(email), manual()])
    expect([first, second].every(signedIn)).toBe(true)
    expect(await state(email)).toMatchObject({ ...received, claims: 1 })
  })

  it('处理被占住时最多等几秒就返回，剩下的在后台做完', async () => {
    const { id, email } = await insertUser({ workspace: true })
    const c = client()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const blocker = createAdminTestDb().$client
    let release = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    let locked = () => {}
    const ready = new Promise<void>((resolve) => {
      locked = resolve
    })
    const holding = blocker.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtextextended(${`owner:${id}`}, 0))`
      locked()
      await held
    })
    await ready
    try {
      expect(signedIn(await c.signIn(email))).toBe(true)
      expect(c.background).toHaveLength(1)
      expect(await state(email)).toMatchObject({ eligible: true, grants: 0 })
    } finally {
      release()
      await holding
    }
    await Promise.all(c.background)
    expect(await state(email)).toMatchObject(received)
  }, 20_000)

  it('等待上限到了只登记后台，不抛错', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    let finish = () => {}
    const work = new Promise<void>((resolve) => {
      finish = resolve
    })
    const waitUntil = vi.fn()
    await settleAfterAuth(() => work, { waitUntil }, 1)
    expect(waitUntil).toHaveBeenCalledOnce()
    finish()
    await waitUntil.mock.calls[0]?.[0]
  })
})

describe('哪些账号不自动发', () => {
  it('升级前的账号不自动补，仍可自己领', async () => {
    const { id, email } = await insertUser({ workspace: true, eligible: false })
    const c = client()
    await c.signIn(email)
    expect(await state(email)).toMatchObject({ grants: 0, claims: 0 })
    const claim = { db, userId: id, clientIp: network(), secret: SECRET }
    expect(await claimSignupBonusFor(claim)).toEqual({ status: 'granted', credits: BONUS })
    expect(await claimSignupBonusFor(claim)).toEqual({ status: 'already_claimed' })
    expect(await state(email)).toMatchObject(received)
  })

  it('个人空间已删除的不发，也不再检查', async () => {
    const { id, email } = await insertUser({ workspace: true })
    await sql`update organization set deleted_at = now() where id = ${id}`
    await client().signIn(email)
    expect(await state(email)).toMatchObject({ eligible: false, grants: 0 })
  })

  it('同一网络份数满后不发也不再自动检查，换网络可自己领', async () => {
    const ip = network()
    for (let index = 0; index < 3; index++) {
      const email = address()
      await client(ip).otp(email)
      expect(await state(email)).toMatchObject(received)
    }
    const email = address()
    expect(signedIn(await client(ip).otp(email))).toBe(true)
    const limited = await state(email)
    expect(limited).toMatchObject({ eligible: false, grants: 0, claims: 0 })
    const claim = { db, userId: limited.id, secret: SECRET }
    expect(await claimSignupBonusFor({ ...claim, clientIp: ip })).toEqual({
      status: 'network_limited',
    })
    await client().otp(email)
    expect(await state(email)).toMatchObject({ grants: 0 })
    expect(await claimSignupBonusFor({ ...claim, clientIp: network() })).toEqual({
      status: 'granted',
      credits: BONUS,
    })
  })

  it('取不到访客网络时先不发，标记保留到取得到为止', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const email = address()
    expect(signedIn(await client(null).otp(email))).toBe(true)
    expect(await state(email)).toMatchObject({ eligible: true, grants: 0 })
    await client().otp(email)
    expect(await state(email)).toMatchObject(received)
  })

  it('管理员代登录、改资料不触发，用户自己登录才到账', async () => {
    const target = await insertUser({ workspace: true })
    const operator = await insertUser({ workspace: true, eligible: false })
    await sql`update "user" set role = 'admin' where id = ${operator.id}`
    const c = client()
    const cookie = cookies(await c.signIn(operator.email))
    await sql`insert into admin_step_up (session_id, user_id, method, verified_at, expires_at)
      select id, user_id, 'password', now(), now() + interval '10 minutes'
      from session where user_id = ${operator.id}`
    const requestMeta = { clientIp: network(), requestId: newId() }
    const createAuth = (database: Database) =>
      createWebAuth(config, database, {
        cache: adminCache,
        rateLimiter,
        clientIp: requestMeta.clientIp,
        sendEmail: async () => {},
      })
    const runtime: WebRuntime = {
      config: parseAuthEnv(config, templateConfig),
      db,
      publicDb: db,
      cache: adminCache,
      rateLimiter,
      requestMeta,
      emailQueue: { available: false },
      eventsQueue: { available: false },
      auth: createAuth(db),
      createAuth,
      handleAuthRequest: (request) => handleAuthRequest(request, runtime),
    }
    const response = await executeAdminAuthAction({
      db,
      runtime,
      headers: new Headers({ cookie, origin: ORIGIN, 'content-type': 'application/json' }),
      path: '/admin/impersonate-user',
      body: { userId: target.id },
    })
    expect(response.status).toBe(200)
    expect(await state(target.email)).toMatchObject({ eligible: true, grants: 0, claims: 0 })
    await c.signIn(target.email)
    expect(await state(target.email)).toMatchObject(received)
  })
})

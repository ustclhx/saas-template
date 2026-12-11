import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { hotp, totpStep } from '../src/admin-step-up.ts'
import { TURNSTILE_TOKEN_HEADER } from '../src/index.ts'
import {
  APP_URL,
  cookieHeader,
  countingRateLimiter,
  mockTurnstile,
  nextIp,
  PASSWORD,
  type SetupOptions,
  setup,
  signUpBody,
  testUsers,
} from './helpers.ts'

// 登录第二步（add-two-factor-sign-in）：哪些登录方式会要求、第二步接口的人机验证与限流。
// 「邮箱验证码、登录链接、验证邮件不要求」是 Better Auth 1.7.7 的实际行为（docs/04 §1「两步验证」），
// 升级后这里失败时，同步核对登录页与文档。

const users = testUsers('two-factor-sign-in')
const userIds: string[] = []
const base = { turnstile: false, twoFactor: true, emailOtp: true, magicLink: true } as const

let siteverify: ReturnType<typeof mockTurnstile>
beforeEach(() => {
  vi.restoreAllMocks()
  siteverify = mockTurnstile()
})
afterAll(async () => {
  const sql = setup().db.$client
  if (userIds.length) await sql`delete from two_factor where user_id in ${sql(userIds)}`
  await users.cleanup()
})

const start = (options: SetupOptions = {}) =>
  setup({ config: { auth: base }, rateLimiter: undefined, ...options })

/** 注册并按真实接口开启两步验证 */
async function account(name: string) {
  const s = start()
  const email = users.email(name)
  const signUp = await s.post('/sign-up/email', signUpBody(email))
  userIds.push(((await signUp.clone().json()) as { user: { id: string } }).user.id)
  const cookie = cookieHeader(signUp)
  const enabled = await s.post('/two-factor/enable', { password: PASSWORD }, { cookie })
  expect(enabled.status).toBe(200)
  const { totpURI, backupCodes } = (await enabled.json()) as {
    totpURI: string
    backupCodes: string[]
  }
  const secret = decodeBase32(new URL(totpURI).searchParams.get('secret') ?? '')
  const code = () => hotp(secret, totpStep(new Date()))
  const verified = await s.post('/two-factor/verify-totp', { code: await code() }, { cookie })
  expect(verified.status).toBe(200)
  return { s, email, code, backupCodes, cookie: cookieHeader(verified) }
}

function decodeBase32(value: string) {
  const bits = [...value.replace(/=+$/, '')]
    .map((c) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0'))
    .join('')
  return (bits.match(/.{8}/g) ?? []).map((b) => String.fromCharCode(Number.parseInt(b, 2))).join('')
}

const passwordStep = (s: ReturnType<typeof setup>, email: string) =>
  s.post('/sign-in/email', { email, password: PASSWORD })
const sessionOf = async (s: ReturnType<typeof setup>, cookie: string) =>
  (await s.get('/get-session', { cookie })).json()
const errorCode = async (res: Response) => ((await res.json()) as { code?: string }).code
const lastLoginMethodCookie = (res: Response) =>
  res.headers.getSetCookie().find((c) => c.startsWith('better-auth.last_used_login_method='))

describe('哪些登录方式要求第二步', () => {
  it('密码登录要求：第二步之前没有会话，验证码通过后才有', async () => {
    const a = await account('password')
    const first = await passwordStep(a.s, a.email)
    expect(await first.clone().json()).toEqual({
      twoFactorRedirect: true,
      twoFactorMethods: ['totp'],
    })
    const pending = cookieHeader(first)
    expect(await sessionOf(a.s, pending)).toBeNull()

    const wrong = await a.s.post('/two-factor/verify-totp', { code: 'abcdef' }, { cookie: pending })
    expect([wrong.status, await errorCode(wrong)]).toEqual([401, 'INVALID_CODE'])
    const ok = await a.s.post(
      '/two-factor/verify-totp',
      { code: await a.code() },
      { cookie: pending },
    )
    expect(ok.status).toBe(200)
    expect(await sessionOf(a.s, cookieHeader(ok))).toMatchObject({ user: { email: a.email } })
  })

  it('备用码可以完成第二步，用过的不能再用', async () => {
    const a = await account('backup')
    const submit = async () =>
      a.s.post(
        '/two-factor/verify-backup-code',
        { code: a.backupCodes[0] },
        { cookie: cookieHeader(await passwordStep(a.s, a.email)) },
      )
    expect((await submit()).status).toBe(200)
    const reused = await submit()
    expect([reused.status, await errorCode(reused)]).toEqual([401, 'INVALID_BACKUP_CODE'])
  })

  it('邮箱验证码、登录链接、验证邮件里的链接都不要求，直接建立会话', async () => {
    const a = await account('email-methods')
    const signedIn = async (res: Response) =>
      expect(await sessionOf(a.s, cookieHeader(res))).toMatchObject({ user: { email: a.email } })

    await a.s.post('/send-verification-email', { email: a.email }, { cookie: a.cookie })
    const verify = a.s.sent.find((mail) => mail.type === 'verify-email')
    await signedIn(await a.s.get(verify?.url ?? ''))

    await a.s.post('/email-otp/send-verification-otp', { email: a.email, type: 'sign-in' })
    const otp = a.s.sent.find((mail) => mail.type === 'otp')
    await signedIn(await a.s.post('/sign-in/email-otp', { email: a.email, otp: otp?.otp }))

    await a.s.post('/sign-in/magic-link', { email: a.email })
    const link = a.s.sent.find((mail) => mail.type === 'magic-link')
    await signedIn(await a.s.get(link?.url ?? ''))
  })
})

describe('第二步接口的防护', () => {
  it('未登录时要求人机验证，动作名为 two-factor；已登录开启两步验证时不要求', async () => {
    const a = await account('turnstile')
    const s = start({ config: { auth: { ...base, turnstile: true } } })
    const pending = cookieHeader(await passwordStep(s, a.email))
    const verify = async (cookie: string, token?: string) =>
      s.post(
        '/two-factor/verify-totp',
        { code: await a.code() },
        { cookie, ...(token === undefined ? {} : { [TURNSTILE_TOKEN_HEADER]: token }) },
      )
    const missing = await verify(pending, '')
    expect([missing.status, await errorCode(missing)]).toEqual([403, 'TURNSTILE_FAILED'])
    expect((await verify(pending)).status).toBe(200)
    siteverify.mockClear()
    expect((await verify(a.cookie, '')).status).toBe(200)
    expect(siteverify).not.toHaveBeenCalled()
  })

  it('两个接口与登录共用来源 IP 额度，超过返回 429', async () => {
    const a = await account('limited')
    const pending = cookieHeader(await passwordStep(a.s, a.email))
    const s = start({ rateLimiter: countingRateLimiter(3) })
    const ip = { cookie: pending, 'cf-connecting-ip': nextIp() }
    const statuses = [
      await s.post('/two-factor/verify-totp', { code: 'x' }, ip),
      await s.post('/two-factor/verify-backup-code', { code: 'x' }, ip),
      await s.post('/two-factor/verify-totp', { code: 'x' }, ip),
      await s.post('/two-factor/verify-backup-code', { code: 'x' }, ip),
    ].map((res) => res.status)
    expect(statuses).toEqual([401, 401, 401, 429])
  })

  /** 绕开模板的拦截，用 Better Auth 原来的算法造一份有效的「信任此设备」凭据 */
  async function trustDeviceCookie(s: ReturnType<typeof setup>, email: string) {
    const context = await s.auth.$context
    const found = await context.internalAdapter.findUserByEmail(email)
    const userId = found?.user.id ?? ''
    const identifier = `trust-device-${crypto.randomUUID()}`
    await context.internalAdapter.createVerificationValue({
      value: userId,
      identifier,
      expiresAt: new Date(Date.now() + 86_400_000),
    })
    const sign = async (value: string) => {
      const key = await crypto.subtle.importKey(
        'raw',
        new TextEncoder().encode(context.secret),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign'],
      )
      const bytes = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(value))
      return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    }
    const token = (await sign(`${userId}!${identifier}`))
      .replaceAll('+', '-')
      .replaceAll('/', '_')
      .replaceAll('=', '')
    const value = `${token}!${identifier}`
    const name = context.createAuthCookie('trust_device').name
    return `${name}=${encodeURIComponent(`${value}.${await sign(value)}`)}`
  }

  it('请求体带 trustDevice 或 disableSession 一律 400：不发凭据、不建会话、不消耗备用码', async () => {
    const a = await account('options')
    const pending = cookieHeader(await passwordStep(a.s, a.email))
    const backup = a.backupCodes[0] ?? ''
    const rejected = async (res: Response) => {
      expect([res.status, await errorCode(res)]).toEqual([400, 'TWO_FACTOR_OPTION_NOT_ALLOWED'])
      expect(res.headers.getSetCookie().join()).not.toMatch(/trust_device|session_token/)
    }
    for (const [path, code] of [
      ['/two-factor/verify-totp', await a.code()],
      ['/two-factor/verify-backup-code', backup],
    ] as const)
      for (const field of ['trustDevice', 'disableSession'])
        for (const cookie of [pending, a.cookie]) {
          for (const value of [true, false, null])
            await rejected(await a.s.post(path, { code, [field]: value }, { cookie }))
          const form = new Request(`${APP_URL}/api/auth${path}`, {
            method: 'POST',
            headers: { origin: APP_URL, cookie },
            body: new URLSearchParams({ code, [field]: 'true' }),
          })
          const res = await a.s.auth.handler(form)
          // Better Auth 只收 JSON；表单在解析阶段就被拒绝，同样不执行
          expect(res.status).toBe(415)
          expect(res.headers.getSetCookie().join()).not.toMatch(/trust_device|session_token/)
        }
    const ok = await a.s.post(
      '/two-factor/verify-backup-code',
      { code: backup },
      { cookie: pending },
    )
    expect(ok.status).toBe(200)
  })

  it('密码通过后被封禁：带 disableSession 也拿不到用户资料', async () => {
    const a = await account('banned')
    const pending = cookieHeader(await passwordStep(a.s, a.email))
    await a.s.db.$client`update "user" set banned=true where email=${a.email}`
    const submit = (extra: object) =>
      a.s.post(
        '/two-factor/verify-backup-code',
        { code: a.backupCodes[0], ...extra },
        { cookie: pending },
      )
    const withOption = await submit({ disableSession: true })
    expect(withOption.status).toBe(400)
    expect(await withOption.text()).not.toContain(a.email)
    const plain = await submit({})
    expect(plain.status).toBe(403)
    expect(await plain.text()).not.toContain(a.email)
  })

  it('没有启用的 verify-otp 也不发「信任此设备」凭据', async () => {
    const a = await account('otp')
    const pending = cookieHeader(await passwordStep(a.s, a.email))
    const res = await a.s.post(
      '/two-factor/verify-otp',
      { code: '123456', trustDevice: true },
      { cookie: pending },
    )
    expect(res.status).toBe(400)
    expect(res.headers.getSetCookie().join()).not.toContain('trust_device')
  })

  it('已有的「信任此设备」凭据不能让密码登录跳过第二步', async () => {
    const a = await account('trusted')
    const cookie = await trustDeviceCookie(a.s, a.email)
    const body = { email: a.email, password: PASSWORD }
    const res = await a.s.post('/sign-in/email', body, { cookie: `theme=dark; ${cookie}` })
    expect(await res.clone().json()).toMatchObject({ twoFactorRedirect: true })
    expect(await sessionOf(a.s, cookieHeader(res))).toBeNull()
  })

  it('没有第二步 Cookie 时返回可识别的错误，验证码与备用码不进日志', async () => {
    const a = await account('logs')
    const logs: string[] = []
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const)
      vi.spyOn(console, level).mockImplementation((...args) => void logs.push(JSON.stringify(args)))
    const none = await a.s.post('/two-factor/verify-totp', { code: '135790' })
    expect([none.status, await errorCode(none)]).toEqual([401, 'INVALID_TWO_FACTOR_COOKIE'])
    const pending = cookieHeader(await passwordStep(a.s, a.email))
    await a.s.post('/two-factor/verify-totp', { code: '135790' }, { cookie: pending })
    await a.s.post('/two-factor/verify-backup-code', { code: 'never-logged' }, { cookie: pending })
    expect(logs.join('\n')).not.toMatch(/135790|never-logged/)
  })
})

describe('上次使用登录方式与两步验证', () => {
  it('第一步不写入；第二步 TOTP 失败时不写入，成功时写入 email 且属性与 maxAge 符合配置', async () => {
    const a = await account('last-method-totp')
    const s = start({ config: { auth: { ...base, sessionDays: 45 } } })

    const first = await passwordStep(s, a.email)
    expect(first.status).toBe(200)
    expect(await first.clone().json()).toMatchObject({ twoFactorRedirect: true })
    expect(lastLoginMethodCookie(first)).toBeUndefined()
    const pending = cookieHeader(first)

    // 缺少第二步 Cookie：不写入
    const missing = await s.post('/two-factor/verify-totp', { code: await a.code() })
    expect(missing.status).toBe(401)
    expect(lastLoginMethodCookie(missing)).toBeUndefined()

    // 验证码错误：不写入
    const wrong = await s.post('/two-factor/verify-totp', { code: 'abcdef' }, { cookie: pending })
    expect([wrong.status, await errorCode(wrong)]).toEqual([401, 'INVALID_CODE'])
    expect(lastLoginMethodCookie(wrong)).toBeUndefined()

    // 附带已失效的旧会话 Cookie：freshSessionGuard 在验证码校验之前直接返回 401 SESSION_REQUIRED，不写 Set-Cookie
    await s.db
      .$client`delete from session where user_id = (select id from "user" where email = ${a.email})`
    const stale = await s.post(
      '/two-factor/verify-totp',
      { code: await a.code() },
      { cookie: `${a.cookie}; ${pending}` },
    )
    expect([stale.status, await errorCode(stale)]).toEqual([401, 'SESSION_REQUIRED'])
    expect(lastLoginMethodCookie(stale)).toBeUndefined()
    expect(stale.headers.getSetCookie().join()).not.toContain('session_token')

    // 验证码正确：写入 email，HttpOnly 为 false，Max-Age 与 sessionDays 一致，SameSite/Path 与会话一致
    const ok = await s.post(
      '/two-factor/verify-totp',
      { code: await a.code() },
      { cookie: pending },
    )
    expect(ok.status).toBe(200)
    const method = lastLoginMethodCookie(ok)
    expect(method).toMatch(/^better-auth\.last_used_login_method=email;/)
    expect(method).toContain(`Max-Age=${45 * 86_400}`)
    expect(method).toContain('Path=/')
    expect(method).toContain('SameSite=Lax')
    expect(method).not.toMatch(/;\s*HttpOnly\b/i)
    expect(method).not.toContain(a.email)
  })

  it('第二步备用码失败与重复使用时均不写入，成功时写入 email', async () => {
    const a = await account('last-method-backup')
    const pending = cookieHeader(await passwordStep(a.s, a.email))

    const wrong = await a.s.post(
      '/two-factor/verify-backup-code',
      { code: 'wrong-code' },
      { cookie: pending },
    )
    expect(wrong.status).toBe(401)
    expect(lastLoginMethodCookie(wrong)).toBeUndefined()

    const ok = await a.s.post(
      '/two-factor/verify-backup-code',
      { code: a.backupCodes[0] },
      { cookie: pending },
    )
    expect(ok.status).toBe(200)
    const method = lastLoginMethodCookie(ok)
    expect(method).toMatch(/^better-auth\.last_used_login_method=email;/)
    expect(method).toContain(`Max-Age=${30 * 86_400}`)
    expect(method).not.toMatch(/;\s*HttpOnly\b/i)

    const again = await a.s.post(
      '/two-factor/verify-backup-code',
      { code: a.backupCodes[0] },
      { cookie: cookieHeader(await passwordStep(a.s, a.email)) },
    )
    expect(again.status).toBe(401)
    expect(lastLoginMethodCookie(again)).toBeUndefined()
  })

  it('第二步人机验证失败、限流、携带被禁参数或被封禁时均不写入', async () => {
    const a = await account('last-method-blocked')
    const guarded = start({ config: { auth: { ...base, turnstile: true } } })
    const pending = cookieHeader(await passwordStep(guarded, a.email))

    const failedTurnstile = await guarded.post(
      '/two-factor/verify-totp',
      { code: await a.code() },
      { cookie: pending, [TURNSTILE_TOKEN_HEADER]: '' },
    )
    expect(failedTurnstile.status).toBe(403)
    expect(lastLoginMethodCookie(failedTurnstile)).toBeUndefined()

    const forbiddenOption = await a.s.post(
      '/two-factor/verify-totp',
      { code: await a.code(), trustDevice: true },
      { cookie: pending },
    )
    expect(forbiddenOption.status).toBe(400)
    expect(lastLoginMethodCookie(forbiddenOption)).toBeUndefined()

    const limited = start({ rateLimiter: countingRateLimiter(0) })
    const rateLimited = await limited.post(
      '/two-factor/verify-totp',
      { code: await a.code() },
      { cookie: pending, 'cf-connecting-ip': nextIp() },
    )
    expect(rateLimited.status).toBe(429)
    expect(lastLoginMethodCookie(rateLimited)).toBeUndefined()

    await a.s.db.$client`update "user" set banned=true where email=${a.email}`
    const banned = await a.s.post(
      '/two-factor/verify-backup-code',
      { code: a.backupCodes[0] },
      { cookie: pending },
    )
    expect(banned.status).toBe(403)
    expect(lastLoginMethodCookie(banned)).toBeUndefined()
  })

  it('已登录用户调用 /two-factor/verify-totp 完成开启两步验证时不写入也不覆盖', async () => {
    const s = start()
    const email = users.email('last-method-enable')
    const signUp = await s.post('/sign-up/email', signUpBody(email))
    expect(signUp.status).toBe(200)
    userIds.push(((await signUp.clone().json()) as { user: { id: string } }).user.id)
    // 先验证邮箱，避免邮箱验证码登录时触发未验证账号的密码凭据清理
    await s.post('/send-verification-email', { email }, { cookie: cookieHeader(signUp) })
    const verify = s.sent.find((mail) => mail.type === 'verify-email')
    await s.get(verify?.url ?? '')

    // 用邮箱验证码登录，模拟非密码登录的用户在账号设置里开启两步验证
    await s.post('/email-otp/send-verification-otp', { email, type: 'sign-in' })
    const otp = s.sent.find((mail) => mail.type === 'otp')
    const otpSignIn = await s.post('/sign-in/email-otp', { email, otp: otp?.otp })
    expect(otpSignIn.status).toBe(200)
    expect(lastLoginMethodCookie(otpSignIn)).toMatch(
      /^better-auth\.last_used_login_method=email-otp;/,
    )
    const sessionCookie = cookieHeader(otpSignIn)

    const enabled = await s.post(
      '/two-factor/enable',
      { password: PASSWORD },
      { cookie: sessionCookie },
    )
    expect(enabled.status).toBe(200)
    const { totpURI } = (await enabled.json()) as { totpURI: string }
    const secret = decodeBase32(new URL(totpURI).searchParams.get('secret') ?? '')
    const code = await hotp(secret, totpStep(new Date()))

    // 开启绑定会刷新会话 Cookie，但不能把上次登录方式改写成 email
    const verified = await s.post('/two-factor/verify-totp', { code }, { cookie: sessionCookie })
    expect(verified.status).toBe(200)
    expect(verified.headers.getSetCookie().join()).toContain('session_token=')
    expect(lastLoginMethodCookie(verified)).toBeUndefined()
  })

  it('未开启两步验证的普通密码登录与魔法链接仍正常写入对应登录方式', async () => {
    const s = start()
    const email = users.email('last-method-plain')
    const signUp = await s.post('/sign-up/email', signUpBody(email))
    expect(signUp.status).toBe(200)
    expect(lastLoginMethodCookie(signUp)).toMatch(/^better-auth\.last_used_login_method=email;/)

    const signIn = await passwordStep(s, email)
    expect(signIn.status).toBe(200)
    expect(lastLoginMethodCookie(signIn)).toMatch(/^better-auth\.last_used_login_method=email;/)

    await s.post('/sign-in/magic-link', { email })
    const link = s.sent.find((mail) => mail.type === 'magic-link')
    const magic = await s.get(link?.url ?? '')
    expect(lastLoginMethodCookie(magic)).toMatch(/^better-auth\.last_used_login_method=magic-link;/)
  })
})

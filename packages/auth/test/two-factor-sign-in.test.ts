import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { hotp, totpStep } from '../src/admin-step-up.ts'
import { TURNSTILE_TOKEN_HEADER } from '../src/index.ts'
import {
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

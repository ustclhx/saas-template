import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ACCOUNT_SWITCHED, ACCOUNT_USER_HEADER } from '../src/index.ts'
import { TURNSTILE_TOKEN_HEADER } from '../src/protection.ts'
import {
  cookieHeader,
  countingRateLimiter,
  mockTurnstile,
  PASSWORD,
  recordingDb,
  setup,
  signUpBody,
  testUsers,
} from './helpers.ts'

// 旧标签页换号：帐户页在 A 账号打开，另一标签页换成 B 登录后，旧页面带着 A 的用户 id 提交，
// 服务端按当前会话（B）核对，不一致时 409 拒绝，B 的资料与密码不变。

const users = testUsers('account-user')
beforeAll(() => users.start())
let siteverify: ReturnType<typeof mockTurnstile>
beforeEach(() => {
  siteverify = mockTurnstile()
})
afterEach(() => vi.restoreAllMocks())
afterAll(() => users.cleanup())

async function signUp(s: ReturnType<typeof setup>, label: string) {
  const email = users.email(label)
  const res = await s.post('/sign-up/email', signUpBody(email))
  expect(res.status).toBe(200)
  const body = (await res.json()) as { user: { id: string; name: string } }
  return { email, id: body.user.id, name: body.user.name, cookie: cookieHeader(res) }
}

const userRow = (s: ReturnType<typeof setup>, id: string) =>
  s.db.query.user.findFirst({ where: (u, { eq }) => eq(u.id, id) })

describe('帐户页写入核对页面加载时的用户', () => {
  it('改资料：请求头是别的用户时 409 ACCOUNT_SWITCHED，资料不变；一致或不带请求头时照常保存', async () => {
    const s = setup()
    const a = await signUp(s, 'a')
    const b = await signUp(s, 'b')

    const stale = await s.post(
      '/update-user',
      { name: 'Written by stale tab' },
      { cookie: b.cookie, [ACCOUNT_USER_HEADER]: a.id },
    )
    expect(stale.status).toBe(409)
    expect(((await stale.json()) as { code: string }).code).toBe(ACCOUNT_SWITCHED)
    expect((await userRow(s, b.id))?.name).toBe(b.name)
    expect((await userRow(s, a.id))?.name).toBe(a.name)

    const same = await s.post(
      '/update-user',
      { name: 'Renamed' },
      { cookie: b.cookie, [ACCOUNT_USER_HEADER]: b.id },
    )
    expect(same.status).toBe(200)
    expect((await userRow(s, b.id))?.name).toBe('Renamed')

    const plain = await s.post('/update-user', { name: 'Plain' }, { cookie: b.cookie })
    expect(plain.status).toBe(200)
    expect((await userRow(s, b.id))?.name).toBe('Plain')
  })

  it('改密码：请求头是别的用户时 409，B 的密码不变', async () => {
    const s = setup()
    const a = await signUp(s, 'pw-a')
    const b = await signUp(s, 'pw-b')
    const res = await s.post(
      '/change-password',
      { currentPassword: PASSWORD, newPassword: 'another-long-password-9' },
      { cookie: b.cookie, [ACCOUNT_USER_HEADER]: a.id },
    )
    expect(res.status).toBe(409)
    expect(
      (await setup().post('/sign-in/email', { email: b.email, password: PASSWORD })).status,
    ).toBe(200)
  })

  it('带账号标记的请求必须通过实时核对：没有会话 401、数据库会话已删（签名缓存仍在）401、封禁 403', async () => {
    const s = setup()
    const a = await signUp(s, 'live')

    const anonymous = await s.post(
      '/send-verification-email',
      { email: a.email, callbackURL: '/account' },
      { [ACCOUNT_USER_HEADER]: a.id },
    )
    expect(anonymous.status).toBe(401)
    expect(((await anonymous.json()) as { code: string }).code).toBe('SESSION_REQUIRED')

    expect(a.cookie).toMatch(/session_data=/)
    await s.db.$client`delete from session where user_id = ${a.id}`
    const revoked = await s.post(
      '/update-user',
      { name: 'Revoked write' },
      { cookie: a.cookie, [ACCOUNT_USER_HEADER]: a.id },
    )
    expect(revoked.status).toBe(401)
    // 不带标记的改资料同样按数据库实时判断（fresh-session.ts 的敏感接口）
    const plain = await s.post('/update-user', { name: 'Revoked write' }, { cookie: a.cookie })
    expect(plain.status).toBe(401)
    expect((await userRow(s, a.id))?.name).toBe(a.name)

    const b = await signUp(s, 'banned')
    await s.db.$client`update "user" set banned = true where id = ${b.id}`
    const banned = await s.post(
      '/update-user',
      { name: 'Banned write' },
      { cookie: b.cookie, [ACCOUNT_USER_HEADER]: b.id },
    )
    expect(banned.status).toBe(403)
    expect(((await banned.json()) as { code: string }).code).toBe('USER_BANNED')
  })
})

// 帐户页发验证邮件时浏览器没有人机验证令牌（已登录免验证）。会话失效、封禁、换号要报各自的错误码，
// 不能报人机验证失败；核对只会拒绝，不能让本该验证的请求免掉人机验证。
describe('人机验证之前核对带账号标记的会话', () => {
  const withTurnstile = { auth: { turnstile: true } } as const
  const noToken = { [TURNSTILE_TOKEN_HEADER]: '' }
  const send = (
    s: ReturnType<typeof setup>,
    account: { email: string },
    headers: Record<string, string>,
  ) =>
    s.post(
      '/send-verification-email',
      { email: account.email, callbackURL: '/account' },
      { ...noToken, ...headers },
    )
  const codeOf = async (res: Response) => ((await res.json()) as { code: string }).code

  it('已退出 401、会话已删 401、封禁 403、换号 409，都不调用人机验证、不发邮件；会话有效时照常发送', async () => {
    const s = setup({ config: withTurnstile, rateLimiter: undefined })
    const a = await signUp(s, 'send-a')
    const b = await signUp(s, 'send-b')
    siteverify.mockClear()
    s.sent.length = 0

    const signedOut = await send(s, a, { [ACCOUNT_USER_HEADER]: a.id })
    expect([signedOut.status, await codeOf(signedOut)]).toEqual([401, 'SESSION_REQUIRED'])

    const switched = await send(s, a, { cookie: b.cookie, [ACCOUNT_USER_HEADER]: a.id })
    expect([switched.status, await codeOf(switched)]).toEqual([409, ACCOUNT_SWITCHED])
    expect(s.sent).toEqual([])

    const valid = await send(s, a, { cookie: a.cookie, [ACCOUNT_USER_HEADER]: a.id })
    expect(valid.status).toBe(200)
    expect(s.sent.map((mail) => [mail.type, mail.to])).toEqual([['verify-email', a.email]])
    s.sent.length = 0

    await s.db.$client`update "user" set banned = true where id = ${b.id}`
    const banned = await send(s, b, { cookie: b.cookie, [ACCOUNT_USER_HEADER]: b.id })
    expect([banned.status, await codeOf(banned)]).toEqual([403, 'USER_BANNED'])

    await s.db.$client`delete from session where user_id = ${a.id}`
    const revoked = await send(s, a, { cookie: a.cookie, [ACCOUNT_USER_HEADER]: a.id })
    expect([revoked.status, await codeOf(revoked)]).toEqual([401, 'SESSION_REQUIRED'])
    expect(s.sent).toEqual([])
    expect(siteverify).not.toHaveBeenCalled()
  })

  it('不带账号标记：没有会话也没有令牌时仍报人机验证失败', async () => {
    const s = setup({ config: withTurnstile })
    const a = await signUp(s, 'plain')
    const res = await send(s, a, {})
    expect([res.status, await codeOf(res)]).toEqual([403, 'TURNSTILE_FAILED'])
  })

  it('带有效的账号标记也不能让登录接口免掉人机验证', async () => {
    const s = setup({ config: withTurnstile })
    const a = await signUp(s, 'bypass')
    const res = await s.post(
      '/sign-in/email',
      { email: a.email, password: PASSWORD },
      { ...noToken, cookie: a.cookie, [ACCOUNT_USER_HEADER]: a.id },
    )
    expect([res.status, await codeOf(res)]).toEqual([403, 'TURNSTILE_FAILED'])
  })

  it('限流在会话核对之前：超出次数后报限流', async () => {
    const s = setup({ config: withTurnstile, rateLimiter: countingRateLimiter(1) })
    const account = { email: users.email('limited') }
    const headers = { [ACCOUNT_USER_HEADER]: 'someone' }
    expect((await send(s, account, headers)).status).toBe(401)
    const limited = await send(s, account, headers)
    expect([limited.status, await codeOf(limited)]).toEqual([429, 'RATE_LIMITED'])
  })

  it('带有效账号标记发验证邮件只查一次会话表，不重复查库', async () => {
    const { db, queries } = recordingDb()
    const s = setup({ db, config: withTurnstile, rateLimiter: undefined })
    const a = await signUp(s, 'single-query')
    queries.length = 0

    const res = await send(s, a, { cookie: a.cookie, [ACCOUNT_USER_HEADER]: a.id })
    expect(res.status).toBe(200)
    const sessionSelects = queries.filter((q) =>
      /select\b[\s\S]*from\s+"?session"?\b/i.test(q.query),
    )
    expect(sessionSelects).toHaveLength(1)
  })

  it('前置核对仅限发验证邮件：/two-factor/verify-totp 不受 protection 提前核对影响', async () => {
    const s = setup({
      config: { auth: { turnstile: true, twoFactor: true } },
      rateLimiter: undefined,
    })
    const a = await signUp(s, 'totp-scope')
    // 无会话且无 Turnstile 令牌、但带账号标记：/two-factor/verify-totp 仍由 Turnstile 拦截（403），不会提前报 401
    const res = await s.post(
      '/two-factor/verify-totp',
      { code: '123456' },
      { ...noToken, [ACCOUNT_USER_HEADER]: a.id },
    )
    expect([res.status, await codeOf(res)]).toEqual([403, 'TURNSTILE_FAILED'])
  })
})

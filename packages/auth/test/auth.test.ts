import { env } from 'cloudflare:workers'
import { defineTemplateConfig } from '@saas/config'
import { createDb } from '@saas/db'
import { isUuidV7, newId } from '@saas/shared'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createAuth } from '../src/index.ts'
import { EMAIL_OTP_EXPIRES_IN_SECONDS } from '../src/otp-expiry.ts'
import {
  AUTH_ERROR_LOG,
  app,
  setup as baseSetup,
  mockTurnstile,
  PASSWORD,
  type SetupOptions,
  signUpBody,
  silenceExpectedErrors,
  testEnv,
  testUsers,
} from './helpers.ts'

// createAuth 的登录方式开关（tasks.md 2.1，specs/user-auth「可配置的登录方式」）：
// 在 workerd 中经 Hyperdrive 连接本地 PG；OAuth 凭据为假值，邮件发送为记录调用的假实现，
// 不访问任何外部服务（OAuth 登录只生成授权 URL，不请求提供方）。

const users = testUsers('login-methods')
const { email, createdOrgs } = users
const setup = (config: SetupOptions['config'] = {}) => baseSetup({ config })

beforeAll(() => users.start())
beforeEach(() => {
  mockTurnstile()
})
afterEach(() => {
  vi.restoreAllMocks()
})
afterAll(() => users.cleanup())

describe('邮箱密码', () => {
  it('开启时可注册，user id 为 generateId 生成的 UUIDv7（默认不发验证邮件）', async () => {
    const { post, sent } = setup()
    const address = email('signup')
    const res = await post('/sign-up/email', signUpBody(address))
    expect(res.status).toBe(200)
    const body = (await res.json()) as { user: { id: string; email: string } }
    expect(isUuidV7(body.user.id)).toBe(true)

    const db = createDb(env.HYPERDRIVE)
    const row = await db.query.user.findFirst({ where: (u, { eq }) => eq(u.id, body.user.id) })
    expect(row).toMatchObject({ email: address, emailVerified: false, role: 'user' })
    const acc = await db.query.account.findFirst({
      where: (a, { eq }) => eq(a.userId, body.user.id),
    })
    expect(isUuidV7(acc?.id ?? '')).toBe(true)
    expect(acc?.providerId).toBe('credential')

    expect(sent).toEqual([])
  })

  it('开启时可用密码登录，会话 id 为 UUIDv7', async () => {
    const { post } = setup()
    const address = email('signin')
    expect((await post('/sign-up/email', signUpBody(address))).status).toBe(200)
    const res = await post('/sign-in/email', {
      email: address,
      password: signUpBody(address).password,
    })
    expect(res.status).toBe(200)
    const { user: signedIn } = (await res.json()) as { user: { id: string } }
    const db = createDb(env.HYPERDRIVE)
    const sessions = await db.query.session.findMany({
      where: (t, { eq }) => eq(t.userId, signedIn.id),
    })
    expect(sessions.length).toBeGreaterThan(0)
    for (const s of sessions) expect(isUuidV7(s.id)).toBe(true)
  })

  it('开启时找回密码发送重置邮件', async () => {
    const { post, sent } = setup()
    const address = email('reset')
    expect((await post('/sign-up/email', signUpBody(address))).status).toBe(200)
    expect((await post('/request-password-reset', { email: address })).status).toBe(200)
    expect(sent.map((m) => m.type)).toEqual(['reset-password'])
  })

  it('用邮箱验证码注册、没有密码的账号，经找回密码能设一个并用它登录', async () => {
    const { post, sent } = setup()
    const address = email('otp-only')
    await post('/email-otp/send-verification-otp', { email: address, type: 'sign-in' })
    const otp = sent.find((message) => message.type === 'otp')?.otp
    expect((await post('/sign-in/email-otp', { email: address, otp })).status).toBe(200)
    await post('/request-password-reset', { email: address })
    const url = sent.find((message) => message.type === 'reset-password')?.url ?? ''
    const token = new URL(url).pathname.split('/').at(-1)
    expect((await post('/reset-password', { token, newPassword: PASSWORD })).status).toBe(200)
    const signIn = await post('/sign-in/email', { email: address, password: PASSWORD })
    expect(signIn.status).toBe(200)
  })

  it('关闭时注册、登录、找回密码接口都返回错误，不创建用户也不发邮件', async () => {
    silenceExpectedErrors(AUTH_ERROR_LOG)
    // 先在开启时注册一个已有账号，确认关闭后找回密码也不会给已有账号发邮件
    const existing = email('existing')
    expect((await setup().post('/sign-up/email', signUpBody(existing))).status).toBe(200)

    const { post, sent } = setup({ auth: { emailPassword: false } })
    expect((await post('/request-password-reset', { email: existing })).status).toBe(400)
    const address = email('disabled')
    const signUp = await post('/sign-up/email', signUpBody(address))
    expect(signUp.status).toBeGreaterThanOrEqual(400)
    const signIn = await post('/sign-in/email', {
      email: address,
      password: signUpBody(address).password,
    })
    expect(signIn.status).toBeGreaterThanOrEqual(400)
    const reset = await post('/request-password-reset', { email: address })
    expect(reset.status).toBeGreaterThanOrEqual(400)

    const db = createDb(env.HYPERDRIVE)
    expect(await db.query.user.findFirst({ where: (u, { eq }) => eq(u.email, address) })).toBe(
      undefined,
    )
    expect(sent).toEqual([])
  })
})

describe('魔法链接', () => {
  it('关闭时（默认）发送接口返回错误且不发邮件', async () => {
    const { post, sent } = setup()
    const res = await post('/sign-in/magic-link', { email: email('ml-off') })
    expect(res.status).toBe(404)
    expect(sent).toEqual([])
  })

  it('开启时发送魔法链接邮件', async () => {
    const { post, sent } = setup({ auth: { magicLink: true } })
    const address = email('ml-on')
    const res = await post('/sign-in/magic-link', { email: address })
    expect(res.status).toBe(200)
    expect(sent).toEqual([{ type: 'magic-link', to: address, url: expect.any(String) }])
  })
})

describe('邮箱验证码', () => {
  it('关闭时发送接口返回错误且不发邮件', async () => {
    const { post, sent } = setup({ auth: { emailOtp: false } })
    const res = await post('/email-otp/send-verification-otp', {
      email: email('otp-off'),
      type: 'sign-in',
    })
    expect(res.status).toBe(404)
    expect(sent).toEqual([])
  })

  it('开启时（默认）发送验证码邮件', async () => {
    const { post, sent } = setup()
    const address = email('otp-on')
    const res = await post('/email-otp/send-verification-otp', { email: address, type: 'sign-in' })
    expect(res.status).toBe(200)
    // 验证码实际有效期取 otp-expiry.ts，与登录页、邮件文案同一来源
    const row = await createDb(env.HYPERDRIVE).query.verification.findFirst({
      where: (v, { eq }) => eq(v.identifier, `sign-in-otp-${address}`),
    })
    const seconds = ((row?.expiresAt.getTime() ?? 0) - (row?.createdAt.getTime() ?? 0)) / 1000
    expect(Math.round(seconds)).toBe(EMAIL_OTP_EXPIRES_IN_SECONDS)
    expect(sent).toEqual([
      { type: 'otp', to: address, otp: expect.stringMatching(/^\d{6}$/), purpose: 'sign-in' },
    ])
  })

  it('与魔法链接同时开启时两者都可用', async () => {
    const { post, sent } = setup({ auth: { emailOtp: true, magicLink: true } })
    const address = email('both')
    expect(
      (await post('/email-otp/send-verification-otp', { email: address, type: 'sign-in' })).status,
    ).toBe(200)
    expect((await post('/sign-in/magic-link', { email: address })).status).toBe(200)
    expect(sent.map((m) => m.type)).toEqual(['otp', 'magic-link'])
  })
})

describe('验证码找回密码跟随邮箱密码开关', () => {
  const resetCalls = (address: string) =>
    [
      ['/forget-password/email-otp', { email: address }],
      ['/email-otp/request-password-reset', { email: address }],
      ['/email-otp/reset-password', { email: address, otp: '000000', password: PASSWORD }],
    ] as const

  it('emailPassword 关闭时三个接口 404，找回密码类型的验证码不发邮件', async () => {
    const address = email('otp-reset-off')
    expect((await setup().post('/sign-up/email', signUpBody(address))).status).toBe(200)
    const { post, sent } = setup({ auth: { emailPassword: false } })
    for (const [path, body] of resetCalls(address))
      expect((await post(path, body)).status).toBe(404)
    const otp = await post('/email-otp/send-verification-otp', {
      email: address,
      type: 'forget-password',
    })
    expect(otp.status).toBe(200)
    expect(sent).toEqual([])
  })

  it('emailPassword 开启时照常发找回密码验证码', async () => {
    const address = email('otp-reset-on')
    const { post, sent } = setup()
    expect((await post('/sign-up/email', signUpBody(address))).status).toBe(200)
    const [forget, request, reset] = resetCalls(address)
    expect((await post(...forget)).status).toBe(200)
    expect((await post(...request)).status).toBe(200)
    // 验证码不对返回 400 而不是 404：接口存在
    expect((await post(...reset)).status).toBe(400)
    expect(sent).toEqual([
      {
        type: 'otp',
        to: address,
        otp: expect.stringMatching(/^\d{6}$/),
        purpose: 'forget-password',
      },
      {
        type: 'otp',
        to: address,
        otp: expect.stringMatching(/^\d{6}$/),
        purpose: 'forget-password',
      },
    ])
  })
})

describe('认证异常不外泄收件地址与验证码', () => {
  /** 收集本测试里所有控制台输出（日志一行一个 JSON），测试结束还原 */
  function captureConsole() {
    const lines: string[] = []
    const text = (args: unknown[]) =>
      args
        .map((a) => (a instanceof Error ? `${a.name}: ${a.message}\n${a.stack}` : String(a)))
        .join(' ')
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const)
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        lines.push(text(args))
      })
    return lines
  }

  it.each(['handler', 'fetch'] as const)(
    '发码时数据库写入失败（%s 入口）：返回空体 500，日志只有固定错误类别，不含收件地址、验证码与 SQL 参数',
    async (entry) => {
      // 只读连接让写入验证码记录真实失败（25006），Drizzle 异常的 message 带 SQL 参数（收件地址、明文验证码）
      const db = createDb(env.HYPERDRIVE, { connection: { default_transaction_read_only: true } })
      const rows: { identifier?: string; value?: string }[] = []
      const insert = db.insert.bind(db)
      db.insert = ((table: Parameters<typeof insert>[0]) => {
        const builder = insert(table)
        const values = builder.values.bind(builder)
        builder.values = ((row: (typeof rows)[number]) => {
          rows.push(row)
          return values(row as never)
        }) as typeof builder.values
        return builder
      }) as typeof db.insert
      const { post, sent } = baseSetup({ db, entry })
      const address = email('leak-probe')
      const lines = captureConsole()

      const res = await post('/email-otp/send-verification-otp', {
        email: address,
        type: 'sign-in',
      })
      expect(res.status).toBe(500)
      expect(await res.text()).toBe('')
      expect(sent).toEqual([])
      const otp = rows.find((row) => row.identifier?.includes(address))?.value?.split(':')[0]
      expect(otp).toMatch(/^\d{6}$/)

      const output = lines.join('\n')
      expect(output).not.toContain(address.split('@')[0])
      expect(output).not.toContain(otp)
      expect(output).not.toMatch(/params|Failed query|insert into/i)
      expect(output).toContain('"event":"auth.api_error"')
      expect(output).toContain('"dbCode":"25006"')
    },
  )

  it('正常发码不输出日志', async () => {
    const { post, sent } = setup()
    const lines = captureConsole()
    const address = email('otp-quiet')
    const res = await post('/email-otp/send-verification-otp', { email: address, type: 'sign-in' })
    expect(res.status).toBe(200)
    expect(sent).toHaveLength(1)
    expect(lines).toEqual([])
  })
})

describe('OAuth', () => {
  it('只启用配置中的提供方：启用的返回授权 URL，未启用的返回错误', async () => {
    silenceExpectedErrors(AUTH_ERROR_LOG)
    const { post } = setup({ auth: { oauth: ['google'] } })
    const google = await post('/sign-in/social', { provider: 'google', disableRedirect: true })
    expect(google.status).toBe(200)
    const { url } = (await google.json()) as { url: string }
    expect(new URL(url).hostname).toBe('accounts.google.com')
    expect(new URL(url).searchParams.get('client_id')).toBe('fake-google-id')

    const github = await post('/sign-in/social', { provider: 'github', disableRedirect: true })
    expect(github.status).toBeGreaterThanOrEqual(400)
  })

  it('全部关闭时任何提供方都返回错误', async () => {
    silenceExpectedErrors(AUTH_ERROR_LOG)
    const { post } = setup({ auth: { oauth: [] } })
    for (const provider of ['google', 'github']) {
      const res = await post('/sign-in/social', { provider, disableRedirect: true })
      expect(res.status).toBeGreaterThanOrEqual(400)
    }
  })

  it('启用的提供方缺少凭据时 createAuth 直接报错（只列变量名）', () => {
    expect(() =>
      createAuth({ ...testEnv, GITHUB_CLIENT_SECRET: undefined }, createDb(env.HYPERDRIVE), {
        config: defineTemplateConfig({ app, auth: { oauth: ['github'] } }),
        sendEmail: async () => {},
      }),
    ).toThrow('Invalid environment: missing GITHUB_CLIENT_SECRET')
  })
})

describe('两步验证', () => {
  it('关闭时（默认）接口不存在', async () => {
    const { post } = setup()
    expect((await post('/two-factor/enable', { password: 'x' })).status).toBe(404)
  })

  it('开启时接口存在（未登录返回 401）', async () => {
    const { post } = setup({ auth: { twoFactor: true } })
    expect((await post('/two-factor/enable', { password: 'x' })).status).toBe(401)
  })
})

describe('其他插件开关', () => {
  it('publicApi 关闭时（默认）API Key 接口不存在', async () => {
    const { post } = setup()
    expect((await post('/api-key/create', { name: 'k' })).status).toBe(404)
  })

  it('multiTenant=false 时用户不能自行创建空间', async () => {
    const { post } = setup()
    const signUp = await post('/sign-up/email', signUpBody(email('org')))
    const cookie = signUp.headers.get('set-cookie')?.split(';')[0] ?? ''
    expect(cookie).not.toBe('')
    const res = await post(
      '/organization/create',
      { name: 'Team', slug: `t-${newId()}` },
      { cookie },
    )
    expect(res.status).toBe(403)
  })

  it('organization 插件在 uuid 列上可用：multiTenant=true 时创建空间与 owner 成员', async () => {
    const { post } = setup({ tenancy: { multiTenant: true } })
    const signUp = await post('/sign-up/email', signUpBody(email('team')))
    const cookie = signUp.headers.get('set-cookie')?.split(';')[0] ?? ''
    const res = await post(
      '/organization/create',
      { name: 'Team', slug: `t-${newId()}` },
      { cookie },
    )
    expect(res.status).toBe(200)
    const org = (await res.json()) as { id: string }
    expect(isUuidV7(org.id)).toBe(true)

    const db = createDb(env.HYPERDRIVE)
    const row = await db.query.organization.findFirst({ where: (o, { eq }) => eq(o.id, org.id) })
    expect(row).toMatchObject({ isPersonal: false, deletedAt: null })
    const members = await db.query.member.findMany({
      where: (m, { eq }) => eq(m.organizationId, org.id),
    })
    expect(members).toHaveLength(1)
    expect(members[0]?.role).toBe('owner')
    expect(isUuidV7(members[0]?.id ?? '')).toBe(true)
    createdOrgs.push(org.id)
  })
})

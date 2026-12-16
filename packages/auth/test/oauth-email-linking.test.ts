import { newId } from '@saas/shared'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { googleEmailOwnershipProven } from '../src/oauth-email.ts'
import { TURNSTILE_SITEVERIFY_URL } from '../src/protection.ts'
import { cookieHeader, setup, signUpBody, testUsers } from './helpers.ts'

// 第三方登录按同邮箱自动并入已有账号的条件（docs/04-auth-and-tenancy.md §1）。
// Google / GitHub 的 token 与资料接口由 fetch 替身返回，不访问外部服务。

const users = testUsers('oauth-email-linking')
const domain = (address: string) => address.slice(address.indexOf('@') + 1)

beforeEach(() => users.start())
afterEach(() => vi.restoreAllMocks())
afterAll(() => users.cleanup())

type Setup = ReturnType<typeof setup>
type GoogleClaims = { sub: string; email: string; email_verified: boolean; hd?: string }

const b64url = (value: unknown) =>
  btoa(JSON.stringify(value)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

function mockProviders(google?: GoogleClaims, github?: { id: number; email: string }) {
  const original = globalThis.fetch
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input)
    if (url === TURNSTILE_SITEVERIFY_URL) return Response.json({ success: true })
    if (google && url.startsWith('https://oauth2.googleapis.com/token')) {
      const idToken = `${b64url({ alg: 'none', typ: 'JWT' })}.${b64url({ ...google, name: 'G' })}.sig`
      return Response.json({ access_token: 'a', id_token: idToken, token_type: 'Bearer' })
    }
    if (github && url.startsWith('https://github.com/login/oauth/access_token'))
      return Response.json({ access_token: 'a', token_type: 'bearer', scope: 'user:email' })
    if (github && url === 'https://api.github.com/user')
      return Response.json({ id: github.id, login: 'gh', name: 'GH', email: github.email })
    if (github && url === 'https://api.github.com/user/emails')
      return Response.json([{ email: github.email, primary: true, verified: true }])
    return original(input, init)
  })
}

/** 走一次完整的第三方登录：发起（参数同登录页的 OAuthButton）→ 回调，返回回调响应 */
async function oauthSignIn(s: Setup, provider: 'google' | 'github') {
  const init = await s.post('/sign-in/social', {
    provider,
    callbackURL: '/app',
    errorCallbackURL: '/login',
    disableRedirect: true,
  })
  expect(init.status).toBe(200)
  const { url } = (await init.json()) as { url: string }
  const state = new URL(url).searchParams.get('state') ?? ''
  return s.get(`/callback/${provider}?code=mock-code&state=${encodeURIComponent(state)}`, {
    cookie: cookieHeader(init),
  })
}

/** 已用邮箱密码开户并完成邮箱验证的旧账号 */
async function verifiedLocalUser(s: Setup, email: string) {
  const res = await s.post('/sign-up/email', signUpBody(email))
  expect(res.status).toBe(200)
  const { user } = (await res.json()) as { user: { id: string } }
  await s.db.$client`update "user" set email_verified = true where id = ${user.id}`
  return user.id
}

type SessionUser = { id: string; email: string; emailVerified: boolean }

async function sessionUser(s: Setup, res: Response): Promise<SessionUser | null> {
  const cookie = cookieHeader(res)
  if (!cookie.includes('session_token')) return null
  const session = await s.get('/get-session', { cookie })
  return ((await session.json()) as { user?: SessionUser } | null)?.user ?? null
}

async function sessionUserId(s: Setup, res: Response) {
  return (await sessionUser(s, res))?.id ?? null
}

async function dbUser(s: Setup, userId: string) {
  const [row] = await s.db.$client<{ email: string; email_verified: boolean }[]>`
    select email, email_verified from "user" where id = ${userId}`
  return row
}

const NOT_LINKED = '/login?error=account_not_linked'

async function providerAccounts(s: Setup, userId: string, providerId: string) {
  return s.db
    .$client`select account_id from account where user_id = ${userId} and provider_id = ${providerId}`
}

const config = { auth: { oauth: ['google', 'github'] as ('google' | 'github')[] } }

describe('Google 邮箱归属判断', () => {
  it('只认 Gmail 或 hd 等于邮箱域名的已验证地址', () => {
    const ok = (claims: Record<string, unknown>) => googleEmailOwnershipProven(claims)
    expect(ok({ email: 'a@gmail.com', email_verified: true })).toBe(true)
    expect(ok({ email: 'a@GoogleMail.com', email_verified: true })).toBe(true)
    expect(ok({ email: 'a@corp.test', email_verified: true, hd: 'Corp.test' })).toBe(true)
    expect(ok({ email: 'a@gmail.com', email_verified: false })).toBe(false)
    expect(ok({ email: 'a@gmail.com', email_verified: 'true' })).toBe(false)
    expect(ok({ email: 'a@corp.test', email_verified: true })).toBe(false)
    expect(ok({ email: 'a@corp.test', email_verified: true, hd: 'other.test' })).toBe(false)
    expect(ok({ email: 'a@sub.corp.test', email_verified: true, hd: 'corp.test' })).toBe(false)
    expect(ok({ email_verified: true, hd: 'corp.test' })).toBe(false)
  })
})

describe('第三方登录按同邮箱并入已有账号', () => {
  it('Gmail 已验证：关联到旧账号并建立旧账号的会话', async () => {
    const s = setup({ config })
    const email = users.emailAt('gmail', 'gmail.com')
    const userId = await verifiedLocalUser(s, email)
    mockProviders({ sub: `g-${newId()}`, email, email_verified: true })
    const res = await oauthSignIn(s, 'google')
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).not.toContain('error=')
    expect(await sessionUserId(s, res)).toBe(userId)
    expect(await providerAccounts(s, userId, 'google')).toHaveLength(1)
  })

  it('Workspace 邮箱带匹配的 hd：关联到旧账号', async () => {
    const s = setup({ config })
    const email = users.email('hd')
    const userId = await verifiedLocalUser(s, email)
    mockProviders({ sub: `g-${newId()}`, email, email_verified: true, hd: domain(email) })
    const res = await oauthSignIn(s, 'google')
    expect(await sessionUserId(s, res)).toBe(userId)
    expect(await providerAccounts(s, userId, 'google')).toHaveLength(1)
  })

  // 拒绝组：回到登录页（实际的 errorCallbackURL），无会话、无关联，旧账号仍是已验证
  const rejected: {
    name: string
    provider: 'google' | 'github'
    claims: (email: string) => Parameters<typeof mockProviders>
    gmail?: boolean
  }[] = [
    {
      name: '非 Gmail 且无 hd，只有 email_verified',
      provider: 'google',
      claims: (email) => [{ sub: `g-${newId()}`, email, email_verified: true }],
    },
    {
      name: 'hd 与邮箱域名不一致',
      provider: 'google',
      claims: (email) => [
        { sub: `g-${newId()}`, email, email_verified: true, hd: 'other.example' },
      ],
    },
    {
      name: 'Gmail 但 email_verified=false',
      provider: 'google',
      gmail: true,
      claims: (email) => [{ sub: `g-${newId()}`, email, email_verified: false }],
    },
    {
      name: 'GitHub 已验证邮箱',
      provider: 'github',
      claims: (email) => [undefined, { id: Math.floor(Math.random() * 1e9), email }],
    },
  ]
  it.each(rejected)('不关联：$name', async ({ provider, claims, gmail }) => {
    const s = setup({ config })
    const email = gmail ? users.emailAt('reject', 'gmail.com') : users.email('reject')
    const userId = await verifiedLocalUser(s, email)
    mockProviders(...claims(email))
    const res = await oauthSignIn(s, provider)
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe(NOT_LINKED)
    expect(await sessionUserId(s, res)).toBeNull()
    expect(await providerAccounts(s, userId, provider)).toHaveLength(0)
    expect(await dbUser(s, userId)).toEqual({ email, email_verified: true })
  })

  // 本站旧账号邮箱未验证：即使 Google 能证明 Gmail 归属也不并入（Better Auth 默认 requireLocalEmailVerified），旧账号保持未验证
  it('不关联：本站旧账号邮箱未验证（Gmail 已验证也一样）', async () => {
    const s = setup({ config })
    const email = users.emailAt('unverified-local', 'gmail.com')
    const res0 = await s.post('/sign-up/email', signUpBody(email))
    expect(res0.status).toBe(200)
    const { user } = (await res0.json()) as { user: { id: string } }
    expect(await dbUser(s, user.id)).toEqual({ email, email_verified: false })
    mockProviders({ sub: `g-${newId()}`, email, email_verified: true })
    const res = await oauthSignIn(s, 'google')
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe(NOT_LINKED)
    expect(await sessionUserId(s, res)).toBeNull()
    expect(await providerAccounts(s, user.id, 'google')).toHaveLength(0)
    expect(await dbUser(s, user.id)).toEqual({ email, email_verified: false })
  })

  // 收紧前已建立的关联：按提供方用户标识登录，提供方返回原邮箱或换了邮箱都不改动站内邮箱与验证标记
  const linked = (['google', 'github'] as const).flatMap((provider) =>
    (['same', 'changed'] as const).map((providerEmail) => ({ provider, providerEmail })),
  )
  it.each(linked)(
    '已关联的 $provider 身份照常登录（提供方邮箱：$providerEmail）',
    async ({ provider, providerEmail }) => {
      const s = setup({ config })
      const email = users.email(`linked-${provider}`)
      const userId = await verifiedLocalUser(s, email)
      const accountId =
        provider === 'google' ? `g-${newId()}` : String(Math.floor(Math.random() * 1e9))
      await s.db
        .$client`insert into account (id, account_id, provider_id, user_id, created_at, updated_at)
        values (${newId()}, ${accountId}, ${provider}, ${userId}, now(), now())`
      const returned = providerEmail === 'same' ? email : users.email(`linked-${provider}-new`)
      if (provider === 'google')
        mockProviders({ sub: accountId, email: returned, email_verified: true })
      else mockProviders(undefined, { id: Number(accountId), email: returned })
      const res = await oauthSignIn(s, provider)
      expect(res.headers.get('location')).toBe('/app')
      expect(await sessionUser(s, res)).toMatchObject({ id: userId, email, emailVerified: true })
      expect(await dbUser(s, userId)).toEqual({ email, email_verified: true })
    },
  )

  // 已关联的身份：站内邮箱与提供方邮箱相同时，Google 证明归属才会把未验证的旧账号标为已验证；GitHub 不会
  it.each([
    { provider: 'google' as const, verified: true },
    { provider: 'github' as const, verified: false },
  ])(
    '已关联的 $provider 身份登录、本站邮箱未验证：验证状态变为 $verified',
    async ({ provider, verified }) => {
      const s = setup({ config })
      const email = users.emailAt(`unverified-linked-${provider}`, 'gmail.com')
      const res0 = await s.post('/sign-up/email', signUpBody(email))
      const { user } = (await res0.json()) as { user: { id: string } }
      const accountId =
        provider === 'google' ? `g-${newId()}` : String(Math.floor(Math.random() * 1e9))
      await s.db
        .$client`insert into account (id, account_id, provider_id, user_id, created_at, updated_at)
      values (${newId()}, ${accountId}, ${provider}, ${user.id}, now(), now())`
      expect(await dbUser(s, user.id)).toEqual({ email, email_verified: false })
      if (provider === 'google') mockProviders({ sub: accountId, email, email_verified: true })
      else mockProviders(undefined, { id: Number(accountId), email })
      const res = await oauthSignIn(s, provider)
      expect(await sessionUserId(s, res)).toBe(user.id)
      expect(await dbUser(s, user.id)).toEqual({ email, email_verified: verified })
    },
  )

  // 已关联的 Google 身份：邮箱与站内不同，或无法证明归属（非 Gmail 且无匹配托管域、提供方未标已验证）时，验证状态保持未验证
  it.each([
    { name: '邮箱与站内邮箱不同', local: 'gmail.com', claimEmail: 'other', claimVerified: true },
    {
      name: '非 Gmail 且无匹配托管域',
      local: 'example.org',
      claimEmail: 'same',
      claimVerified: true,
    },
    { name: '提供方未标已验证', local: 'gmail.com', claimEmail: 'same', claimVerified: false },
  ])(
    '已关联的 Google 身份登录、本站邮箱未验证：$name 时仍为未验证',
    async ({ local, claimEmail, claimVerified }) => {
      const s = setup({ config })
      const email = users.emailAt(`unverified-linked-g-${claimEmail}-${claimVerified}`, local)
      const res0 = await s.post('/sign-up/email', signUpBody(email))
      const { user } = (await res0.json()) as { user: { id: string } }
      const accountId = `g-${newId()}`
      await s.db
        .$client`insert into account (id, account_id, provider_id, user_id, created_at, updated_at)
      values (${newId()}, ${accountId}, 'google', ${user.id}, now(), now())`
      expect(await dbUser(s, user.id)).toEqual({ email, email_verified: false })
      const claimed = claimEmail === 'same' ? email : users.emailAt('someone-else', 'gmail.com')
      mockProviders({ sub: accountId, email: claimed, email_verified: claimVerified })
      const res = await oauthSignIn(s, 'google')
      expect(await sessionUserId(s, res)).toBe(user.id)
      expect(await dbUser(s, user.id)).toEqual({ email, email_verified: false })
    },
  )

  // 每次创建会话都独立检查管理员名单：已关联 Google 登录把未验证账号标为已验证后，名单内的账号被提升
  it('已关联的 Google 身份登录：未验证且在管理员名单的账号变为已验证并提升为管理员', async () => {
    const email = users.emailAt('unverified-linked-admin', 'gmail.com')
    const s = setup({ config, env: { BOOTSTRAP_ADMIN_EMAILS: email } })
    const res0 = await s.post('/sign-up/email', signUpBody(email))
    const { user } = (await res0.json()) as { user: { id: string } }
    const accountId = `g-${newId()}`
    await s.db
      .$client`insert into account (id, account_id, provider_id, user_id, created_at, updated_at)
      values (${newId()}, ${accountId}, 'google', ${user.id}, now(), now())`
    const before = await s.db.query.user.findFirst({ where: (u, { eq }) => eq(u.id, user.id) })
    expect(before).toMatchObject({ emailVerified: false })
    expect(before?.role).not.toBe('admin')
    mockProviders({ sub: accountId, email, email_verified: true })
    const res = await oauthSignIn(s, 'google')
    expect(await sessionUserId(s, res)).toBe(user.id)
    const after = await s.db.query.user.findFirst({ where: (u, { eq }) => eq(u.id, user.id) })
    expect(after).toMatchObject({ emailVerified: true, role: 'admin' })
  })

  it('全新 Google 用户照常注册；第三方邮箱记为未验证，Gmail 记为已验证', async () => {
    const s = setup({ config })
    const thirdParty = users.email('new-third-party')
    mockProviders({ sub: `g-${newId()}`, email: thirdParty, email_verified: true })
    const first = await oauthSignIn(s, 'google')
    expect(await sessionUserId(s, first)).not.toBeNull()
    const gmail = users.emailAt('new-gmail', 'gmail.com')
    vi.restoreAllMocks()
    mockProviders({ sub: `g-${newId()}`, email: gmail, email_verified: true })
    const second = await oauthSignIn(s, 'google')
    expect(await sessionUserId(s, second)).not.toBeNull()
    const rows = await s.db.$client<{ email: string; email_verified: boolean }[]>`
      select email, email_verified from "user" where email in ${s.db.$client([thirdParty, gmail])}`
    const verified = Object.fromEntries(rows.map((r) => [r.email, r.email_verified]))
    expect(verified).toEqual({ [thirdParty]: false, [gmail]: true })
  })
})

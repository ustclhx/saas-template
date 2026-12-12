import { organization, user } from '@saas/db'
import { eq } from 'drizzle-orm'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ensurePersonalWorkspace } from '../src/personal-workspace.ts'
import { TURNSTILE_SITEVERIFY_URL } from '../src/protection.ts'
import { cookieHeader, mockTurnstile, PASSWORD, setup, signUpBody, testUsers } from './helpers.ts'

const users = testUsers('multisite-site')
const ALPHA_ORIGIN = 'https://alpha.example.com'
const BETA_ORIGIN = 'https://beta.example.com'
const multiSites = {
  alpha: { hosts: ['alpha.example.com'], name: 'Alpha' },
  beta: { hosts: ['beta.example.com'], name: 'Beta' },
} as const

beforeEach(() => {
  mockTurnstile()
})

afterAll(async () => {
  vi.restoreAllMocks()
  await users.cleanup()
})

describe('多站注册与空间创建自动记录 site', () => {
  it('单站模式（sites 为空）下 user.site 与 organization.site 保持 null', async () => {
    const s = setup({ config: { tenancy: { multiTenant: true } } })
    const email = users.email('single')
    const res = await s.post('/sign-up/email', signUpBody(email), { host: 'localhost:3000' })
    expect(res.status).toBe(200)
    const { user: created } = (await res.json()) as { user: { id: string } }
    const [u] = await s.db.select({ site: user.site }).from(user).where(eq(user.id, created.id))
    const [org] = await s.db
      .select({ site: organization.site })
      .from(organization)
      .where(eq(organization.id, created.id))
    expect(u?.site).toBeNull()
    expect(org?.site).toBeNull()

    const signIn = await s.post('/sign-in/email', { email, password: PASSWORD })
    const cookie = cookieHeader(signIn)
    const teamRes = await s.post(
      '/organization/create',
      { name: 'Single Team', slug: `single-team-${created.id.slice(-8)}` },
      { cookie, host: 'localhost:3000' },
    )
    expect(teamRes.status).toBe(200)
    const team = (await teamRes.json()) as { id: string; site: string | null }
    users.createdOrgs.push(team.id)
    expect(team.site).toBeNull()
  })

  it('多站模式下按一致的请求 URL 自动写入 user.site、个人空间与团队空间，并拒绝请求体伪造', async () => {
    const s = setup({
      env: { APP_URL: ALPHA_ORIGIN },
      config: {
        sites: multiSites,
        tenancy: { multiTenant: true },
      },
    })
    const emailA = users.email('alpha')
    const forged = await s.post(
      `${ALPHA_ORIGIN}/api/auth/sign-up/email`,
      { ...signUpBody(emailA), site: 'beta' },
      { origin: ALPHA_ORIGIN, host: 'alpha.example.com' },
    )
    expect(forged.status).toBe(400)

    const resA = await s.post(`${ALPHA_ORIGIN}/api/auth/sign-up/email`, signUpBody(emailA), {
      origin: ALPHA_ORIGIN,
      host: 'alpha.example.com',
    })
    expect(resA.status).toBe(200)
    const { user: userA } = (await resA.json()) as {
      user: Record<string, unknown> & { id: string }
    }
    expect(userA).not.toHaveProperty('site')

    const [rowA] = await s.db.select({ site: user.site }).from(user).where(eq(user.id, userA.id))
    const [orgA] = await s.db
      .select({ site: organization.site })
      .from(organization)
      .where(eq(organization.id, userA.id))
    expect(rowA?.site).toBe('alpha')
    expect(orgA?.site).toBe('alpha')

    // 另一站使用一致的 URL 与 Host（含 www 与端口，规范化一致）自动解析到 beta
    const emailB = users.email('beta')
    const resB = await s.post(`${BETA_ORIGIN}/api/auth/sign-up/email`, signUpBody(emailB), {
      origin: BETA_ORIGIN,
      host: 'WWW.BETA.EXAMPLE.COM:443',
    })
    expect(resB.status).toBe(200)
    const { user: userB } = (await resB.json()) as { user: { id: string } }
    const [rowB] = await s.db.select({ site: user.site }).from(user).where(eq(user.id, userB.id))
    const [orgB] = await s.db
      .select({ site: organization.site })
      .from(organization)
      .where(eq(organization.id, userB.id))
    expect(rowB?.site).toBe('beta')
    expect(orgB?.site).toBe('beta')

    // 团队空间按一致的请求 URL 记入 site
    const signIn = await s.post(
      `${BETA_ORIGIN}/api/auth/sign-in/email`,
      { email: emailA, password: PASSWORD },
      { origin: BETA_ORIGIN, host: 'beta.example.com' },
    )
    const cookie = cookieHeader(signIn)
    const teamRes = await s.post(
      `${BETA_ORIGIN}/api/auth/organization/create`,
      { name: 'Beta Team', slug: `beta-team-${userA.id.slice(-8)}` },
      { cookie, origin: BETA_ORIGIN, host: 'beta.example.com' },
    )
    expect(teamRes.status).toBe(200)
    const team = (await teamRes.json()) as { id: string; site: string | null }
    users.createdOrgs.push(team.id)
    expect(team.site).toBe('beta')
    const [teamRow] = await s.db
      .select({ site: organization.site })
      .from(organization)
      .where(eq(organization.id, team.id))
    expect(teamRow?.site).toBe('beta')

    // 已有个人空间再次 ensurePersonalWorkspace 保留原有 site 不覆盖
    const ensured = await ensurePersonalWorkspace(s.db, { id: userA.id }, { site: 'beta' })
    expect(ensured.site).toBe('alpha')
  })

  it('拒绝与 request.url 冲突的 Host 头，未登记域名也不写归属', async () => {
    const s = setup({
      env: { APP_URL: ALPHA_ORIGIN },
      config: { sites: multiSites },
    })
    // URL 为 alpha，Host 伪造为 beta：不信任冲突 Host，归属保持 null
    const emailConflict = users.email('conflict')
    const resConflict = await s.post(
      `${ALPHA_ORIGIN}/api/auth/sign-up/email`,
      signUpBody(emailConflict),
      { origin: ALPHA_ORIGIN, host: 'beta.example.com' },
    )
    expect(resConflict.status).toBe(200)
    const { user: uConflict } = (await resConflict.json()) as { user: { id: string } }
    const [rowConflict] = await s.db
      .select({ site: user.site })
      .from(user)
      .where(eq(user.id, uConflict.id))
    const [orgConflict] = await s.db
      .select({ site: organization.site })
      .from(organization)
      .where(eq(organization.id, uConflict.id))
    expect(rowConflict?.site).toBeNull()
    expect(orgConflict?.site).toBeNull()

    // 未登记域名：归属保持 null
    const emailUnknown = users.email('unknown')
    const resUnknown = await s.post(
      'https://other.example.com/api/auth/sign-up/email',
      signUpBody(emailUnknown),
      { origin: ALPHA_ORIGIN, host: 'other.example.com' },
    )
    expect(resUnknown.status).toBe(200)
    const { user: uUnknown } = (await resUnknown.json()) as { user: { id: string } }
    const [rowUnknown] = await s.db
      .select({ site: user.site })
      .from(user)
      .where(eq(user.id, uUnknown.id))
    expect(rowUnknown?.site).toBeNull()
  })

  it('多站 OAuth：Alpha 与 Beta 各自产出本站回调 redirect_uri，模拟 Beta 回调正确写入 beta 归属', async () => {
    const s = setup({
      env: { APP_URL: ALPHA_ORIGIN },
      config: {
        sites: multiSites,
        auth: { oauth: ['google'] },
      },
    })

    // Alpha 发起 Google 登录 → redirect_uri 落到 Alpha
    const alphaInit = await s.post(
      `${ALPHA_ORIGIN}/api/auth/sign-in/social`,
      { provider: 'google', callbackURL: `${ALPHA_ORIGIN}/app` },
      { origin: ALPHA_ORIGIN, host: 'alpha.example.com' },
    )
    expect(alphaInit.status).toBe(200)
    const alphaBody = (await alphaInit.json()) as { url: string }
    const alphaAuthUrl = new URL(alphaBody.url)
    expect(alphaAuthUrl.searchParams.get('redirect_uri')).toBe(
      `${ALPHA_ORIGIN}/api/auth/callback/google`,
    )

    // Beta 发起 Google 登录 → redirect_uri 落到 Beta
    const betaInit = await s.post(
      `${BETA_ORIGIN}/api/auth/sign-in/social`,
      { provider: 'google', callbackURL: `${BETA_ORIGIN}/app` },
      { origin: BETA_ORIGIN, host: 'beta.example.com' },
    )
    expect(betaInit.status).toBe(200)
    const betaBody = (await betaInit.json()) as { url: string }
    const betaAuthUrl = new URL(betaBody.url)
    expect(betaAuthUrl.searchParams.get('redirect_uri')).toBe(
      `${BETA_ORIGIN}/api/auth/callback/google`,
    )

    // Beta 下等价 Host 别名（www.、大小写、默认端口 :443）→ redirect_uri 仍落到 Beta，不回退到 Alpha
    const betaAliasInit = await s.post(
      `${BETA_ORIGIN}/api/auth/sign-in/social`,
      { provider: 'google', callbackURL: `${BETA_ORIGIN}/app` },
      { origin: BETA_ORIGIN, host: 'WWW.BETA.EXAMPLE.COM:443' },
    )
    expect(betaAliasInit.status).toBe(200)
    const betaAliasBody = (await betaAliasInit.json()) as { url: string }
    expect(new URL(betaAliasBody.url).searchParams.get('redirect_uri')).toBe(
      `${BETA_ORIGIN}/api/auth/callback/google`,
    )

    // Beta 请求无 Host 头 → 仍按 request.url 识别为 Beta
    const betaNoHostInit = await s.post(
      `${BETA_ORIGIN}/api/auth/sign-in/social`,
      { provider: 'google', callbackURL: `${BETA_ORIGIN}/app` },
      { origin: BETA_ORIGIN },
    )
    expect(betaNoHostInit.status).toBe(200)
    const betaNoHostBody = (await betaNoHostInit.json()) as { url: string }
    expect(new URL(betaNoHostBody.url).searchParams.get('redirect_uri')).toBe(
      `${BETA_ORIGIN}/api/auth/callback/google`,
    )

    // 真正冲突（Beta URL + Alpha Host）→ 请求成功但回调不得落到伪造的 Alpha
    const betaConflictInit = await s.post(
      `${BETA_ORIGIN}/api/auth/sign-in/social`,
      { provider: 'google', callbackURL: `${BETA_ORIGIN}/app` },
      { origin: BETA_ORIGIN, host: 'alpha.example.com' },
    )
    expect(betaConflictInit.status).toBe(200)
    const betaConflictBody = (await betaConflictInit.json()) as { url: string }
    expect(new URL(betaConflictBody.url).searchParams.get('redirect_uri')).toBe(
      `${BETA_ORIGIN}/api/auth/callback/google`,
    )

    // 真正冲突（Alpha URL + Beta Host）→ 请求成功但回调不得落到伪造的 Beta
    const alphaConflictInit = await s.post(
      `${ALPHA_ORIGIN}/api/auth/sign-in/social`,
      { provider: 'google', callbackURL: `${ALPHA_ORIGIN}/app` },
      { origin: ALPHA_ORIGIN, host: 'beta.example.com' },
    )
    expect(alphaConflictInit.status).toBe(200)
    const alphaConflictBody = (await alphaConflictInit.json()) as { url: string }
    expect(new URL(alphaConflictBody.url).searchParams.get('redirect_uri')).toBe(
      `${ALPHA_ORIGIN}/api/auth/callback/google`,
    )
    const state = betaAuthUrl.searchParams.get('state')
    expect(state).toBeTruthy()
    const stateCookie = cookieHeader(betaInit)

    // 模拟 Google 回调到 Beta，拦截 token 交换与 userinfo 请求
    const oauthEmail = users.email('oauth-beta')
    const originalFetch = globalThis.fetch
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input)
      if (url === TURNSTILE_SITEVERIFY_URL) {
        return Response.json({ success: true })
      }
      if (url.startsWith('https://oauth2.googleapis.com/token')) {
        const b64url = (value: unknown) =>
          btoa(JSON.stringify(value)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
        const idToken = `${b64url({ alg: 'none', typ: 'JWT' })}.${b64url({
          sub: 'google-sub-beta-1',
          email: oauthEmail,
          email_verified: true,
          name: 'OAuth Beta User',
        })}.sig`
        return Response.json({
          access_token: 'mock-access-token',
          id_token: idToken,
          token_type: 'Bearer',
          expires_in: 3600,
          scope: 'openid email profile',
        })
      }
      if (
        url.startsWith('https://www.googleapis.com/oauth2/') ||
        url.startsWith('https://openidconnect.googleapis.com/')
      ) {
        return Response.json({
          id: 'google-sub-beta-1',
          sub: 'google-sub-beta-1',
          email: oauthEmail,
          verified_email: true,
          email_verified: true,
          name: 'OAuth Beta User',
        })
      }
      return originalFetch(input, init)
    })

    const callbackRes = await s.get(
      `${BETA_ORIGIN}/api/auth/callback/google?code=mock-code&state=${encodeURIComponent(state ?? '')}`,
      { cookie: stateCookie, origin: BETA_ORIGIN, host: 'beta.example.com' },
    )
    expect(callbackRes.status).toBe(302)
    expect(callbackRes.headers.get('location')).toBe(`${BETA_ORIGIN}/app`)

    const [oauthUser] = await s.db
      .select({ id: user.id, site: user.site })
      .from(user)
      .where(eq(user.email, oauthEmail))
    expect(oauthUser?.site).toBe('beta')
    const [oauthOrg] = await s.db
      .select({ site: organization.site })
      .from(organization)
      .where(eq(organization.id, oauthUser?.id ?? ''))
    expect(oauthOrg?.site).toBe('beta')
  })
})

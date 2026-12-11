import { organization, user } from '@saas/db'
import { eq } from 'drizzle-orm'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ensurePersonalWorkspace } from '../src/personal-workspace.ts'
import { cookieHeader, mockTurnstile, PASSWORD, setup, signUpBody, testUsers } from './helpers.ts'

const users = testUsers('multisite-site')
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
    const res = await s.post('/sign-up/email', signUpBody(email), { host: 'alpha.example.com' })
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
      { cookie, host: 'alpha.example.com' },
    )
    expect(teamRes.status).toBe(200)
    const team = (await teamRes.json()) as { id: string; site: string | null }
    users.createdOrgs.push(team.id)
    expect(team.site).toBeNull()
  })

  it('多站模式下按请求 Host 自动写入 user.site、个人空间与团队空间，并拒绝请求体伪造', async () => {
    const s = setup({
      config: {
        sites: multiSites,
        tenancy: { multiTenant: true },
      },
    })
    const emailA = users.email('alpha')
    const forged = await s.post(
      '/sign-up/email',
      { ...signUpBody(emailA), site: 'beta' },
      { host: 'alpha.example.com' },
    )
    expect(forged.status).toBe(400)

    const resA = await s.post('/sign-up/email', signUpBody(emailA), {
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

    // 另一站 Host（带 www 与端口）自动解析到 beta
    const emailB = users.email('beta')
    const resB = await s.post('/sign-up/email', signUpBody(emailB), {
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

    // 团队空间按创建请求 Host 记入 site
    const signIn = await s.post('/sign-in/email', { email: emailA, password: PASSWORD })
    const cookie = cookieHeader(signIn)
    const teamRes = await s.post(
      '/organization/create',
      { name: 'Beta Team', slug: `beta-team-${userA.id.slice(-8)}` },
      { cookie, host: 'beta.example.com' },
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
})

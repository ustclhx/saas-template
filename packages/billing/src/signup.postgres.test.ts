import {
  createDb,
  creditGrant,
  creditLedger,
  member,
  organization,
  setting,
  signupBonusIpClaim,
  user,
} from '@saas/db'
import { newId } from '@saas/shared'
import { eq, inArray } from 'drizzle-orm'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { cleanupSignupBonusIpClaims, SIGNUP_BONUS_IP_CLAIM_RETENTION_DAYS } from './cron.ts'
import {
  getSignupBonusCredits,
  grantSignupBonus,
  SIGNUP_BONUS_DOMAIN_BLACKLIST_KEY,
  SIGNUP_BONUS_NETWORK_WINDOW_DAYS,
} from './signup.ts'
import { signupNetworkHash } from './signup-network.ts'

const url = process.env.BILLING_TEST_DATABASE_URL
if (!url) throw new Error('Missing isolated billing test database')
const db = createDb({ connectionString: url })
const ids: string[] = []
const config = { signupBonusCredits: 100 }
const PER_NETWORK_KEY = 'billing.signupBonusPerNetwork'
/** 每次调用一个新网络：不测同网络上限的用例互不占名额 */
const network = () => signupNetworkHash('test-secret', `2001:db8:${groups()}::1`)
const groups = () => {
  const hex = newId().replaceAll('-', '').slice(-8)
  return `${hex.slice(0, 4)}:${hex.slice(4)}`
}
const claim = async (
  userId: string,
  options: { networkHash?: string | null; auto?: boolean } = {},
) =>
  grantSignupBonus({
    db,
    userId,
    config,
    networkHash: 'networkHash' in options ? (options.networkHash ?? null) : await network(),
    auto: options.auto ?? false,
  })
const eligible = (userId: string, value = true) =>
  db.update(user).set({ signupBonusAutoEligible: value }).where(eq(user.id, userId))
const isEligible = async (userId: string) =>
  (await db.query.user.findFirst({ where: (u, { eq }) => eq(u.id, userId) }))
    ?.signupBonusAutoEligible
async function perNetwork(value: number | null) {
  await db.$client`insert into setting (id,key,value)
    values (${newId()},${PER_NETWORK_KEY},${JSON.stringify(value)}::jsonb)
    on conflict (key) do update set value=excluded.value`
}
async function account(email?: string, verified = true) {
  const id = newId()
  ids.push(id)
  await db
    .insert(user)
    .values({ id, name: 'Signup', email: email ?? `${id}@example.test`, emailVerified: verified })
  await db.insert(organization).values({ id, name: 'Personal', slug: id, isPersonal: true })
  await db.insert(member).values({ id: newId(), organizationId: id, userId: id, role: 'owner' })
  return id
}
async function blacklist(value: unknown) {
  // JSON null is a valid persisted JSON shape; SQL NULL is forbidden by schema.
  await db.$client`insert into setting (id,key,value)
    values (${newId()},${SIGNUP_BONUS_DOMAIN_BLACKLIST_KEY},${JSON.stringify(value)}::jsonb)
    on conflict (key) do update set value=excluded.value`
}
afterEach(async () => {
  vi.restoreAllMocks()
  await db
    .delete(setting)
    .where(inArray(setting.key, [SIGNUP_BONUS_DOMAIN_BLACKLIST_KEY, PER_NETWORK_KEY]))
  if (!ids.length) return
  await db.delete(signupBonusIpClaim).where(inArray(signupBonusIpClaim.userId, ids))
  await db.delete(creditLedger).where(inArray(creditLedger.workspaceId, ids))
  await db.delete(creditGrant).where(inArray(creditGrant.workspaceId, ids))
  await db.delete(member).where(inArray(member.organizationId, ids))
  await db.delete(organization).where(inArray(organization.id, ids))
  await db.delete(user).where(inArray(user.id, ids))
  ids.length = 0
})
afterAll(() => db.$client.end())

describe('signup bonus on PostgreSQL', () => {
  it('uses the actual verified DB flag and grants/ledgers once under repeated concurrent claims', async () => {
    const id = await account(undefined, false)
    expect(await claim(id)).toEqual({ status: 'unverified' })
    expect(await db.select().from(creditGrant).where(eq(creditGrant.workspaceId, id))).toEqual([])
    await db.update(user).set({ emailVerified: true }).where(eq(user.id, id))
    const results = await Promise.all([claim(id), claim(id), claim(id)])
    expect(results.map((r) => r.status).sort()).toEqual([
      'already_claimed',
      'already_claimed',
      'granted',
    ])
    expect(await claim(id)).toEqual({ status: 'already_claimed' })
    expect(
      await db.select().from(creditLedger).where(eq(creditLedger.workspaceId, id)),
    ).toHaveLength(1)
    const [batch] = await db.select().from(creditGrant).where(eq(creditGrant.workspaceId, id))
    expect(batch).toMatchObject({ amount: 100, remaining: 100, source: 'signup', paymentId: null })
    expect(batch?.sourceRef).toMatch(/^[a-f0-9]{64}$/)
    await db.update(user).set({ emailVerified: false }).where(eq(user.id, id))
    expect(await claim(id)).toEqual({ status: 'unverified' })
  })
  it('retains global email identity after account deletion and Gmail alias re-registration', async () => {
    const local = newId().replaceAll('-', '')
    const first = await account(`${local}@gmail.com`)
    expect((await claim(first)).status).toBe('granted')
    await db.update(organization).set({ deletedAt: new Date() }).where(eq(organization.id, first))
    await db.delete(member).where(eq(member.userId, first))
    await db.delete(user).where(eq(user.id, first))
    const second = await account(`${local.slice(0, 5)}.${local.slice(5)}+new@googlemail.com`)
    expect(await claim(second)).toEqual({ status: 'already_claimed' })
    expect(await db.select().from(creditGrant).where(eq(creditGrant.workspaceId, second))).toEqual(
      [],
    )
  })
  it('serializes concurrent first claims in different personal workspaces', async () => {
    const local = newId()
    const first = await account(`${local}@gmail.com`)
    const second = await account(`${local}+other@gmail.com`)
    const results = await Promise.all([claim(first), claim(second)])
    expect(results.map((r) => r.status).sort()).toEqual(['already_claimed', 'granted'])
    expect(
      await db
        .select()
        .from(creditGrant)
        .where(inArray(creditGrant.workspaceId, [first, second])),
    ).toHaveLength(1)
  })
  it('denies normalized exact/subdomains, permits lookalike domains, and defers rather than consumes the claim', async () => {
    await blacklist([' DISPOSABLE.TEST. '])
    const exact = await account()
    const sub = await account()
    const safe = await account()
    await db
      .update(user)
      .set({ email: `${exact}@disposable.test` })
      .where(eq(user.id, exact))
    await db
      .update(user)
      .set({ email: `${sub}@mail.disposable.test` })
      .where(eq(user.id, sub))
    await db
      .update(user)
      .set({ email: `${safe}@notdisposable.test` })
      .where(eq(user.id, safe))
    expect(await claim(exact)).toEqual({ status: 'blacklisted' })
    expect(await claim(sub)).toEqual({ status: 'blacklisted' })
    expect((await claim(safe)).status).toBe('granted')
    await blacklist([])
    expect((await claim(exact)).status).toBe('granted')
  })
  it('rejects malformed persisted blacklist instead of granting with an empty fallback', async () => {
    const id = await account()
    for (const value of [null, {}, ['ok.test', 123], [''], ['@bad.test']]) {
      await blacklist(value)
      await expect(claim(id)).rejects.toThrow('Invalid signup bonus domain blacklist')
    }
    expect(await db.select().from(creditGrant).where(eq(creditGrant.workspaceId, id))).toEqual([])
  })
  it('requires personal ownership and supports disabled bonuses', async () => {
    const id = await account()
    await eligible(id)
    expect(
      await grantSignupBonus({
        db,
        userId: id,
        config: { signupBonusCredits: 0 },
        networkHash: null,
      }),
    ).toEqual({ status: 'disabled' })
    // 站点以后开启赠送时不自动补给之前的人
    expect(await isEligible(id)).toBe(false)
    await db.update(member).set({ role: 'member' }).where(eq(member.userId, id))
    await expect(claim(id)).rejects.toMatchObject({ code: 'PERSONAL_WORKSPACE_REQUIRED' })
    await db.update(member).set({ role: 'owner' }).where(eq(member.userId, id))
    await db.update(organization).set({ isPersonal: false }).where(eq(organization.id, id))
    await expect(claim(id)).rejects.toMatchObject({ code: 'PERSONAL_WORKSPACE_REQUIRED' })
  })

  it('一个账号只有一份：换了邮箱再领、历史批次记在同一空间的都算领过', async () => {
    const id = await account()
    expect((await claim(id)).status).toBe('granted')
    expect(await getSignupBonusCredits(db, id)).toBe(100)
    await db
      .update(user)
      .set({ email: `${newId()}@example.test` })
      .where(eq(user.id, id))
    expect(await claim(id)).toEqual({ status: 'already_claimed' })
    expect(await db.select().from(creditGrant).where(eq(creditGrant.workspaceId, id))).toHaveLength(
      1,
    )
  })
})

describe('自动补发标记', () => {
  it('新账号发一次后清掉标记，之后的自动检查不再处理', async () => {
    const id = await account()
    await eligible(id)
    expect((await claim(id, { auto: true })).status).toBe('granted')
    expect(await isEligible(id)).toBe(false)
    expect(await claim(id, { auto: true })).toEqual({ status: 'not_eligible' })
  })
  it('已有账号不自动补发，自己领取仍到账一份', async () => {
    const id = await account()
    expect(await claim(id, { auto: true })).toEqual({ status: 'not_eligible' })
    expect(await getSignupBonusCredits(db, id)).toBeNull()
    expect((await claim(id)).status).toBe('granted')
    expect(await claim(id)).toEqual({ status: 'already_claimed' })
  })
  it('自动补发与手动领取同时进行只到账一份', async () => {
    const id = await account()
    await eligible(id)
    const results = await Promise.all([
      claim(id, { auto: true }),
      claim(id),
      claim(id, { auto: true }),
      claim(id),
    ])
    expect(results.filter((r) => r.status === 'granted')).toHaveLength(1)
    expect(await db.select().from(creditGrant).where(eq(creditGrant.workspaceId, id))).toHaveLength(
      1,
    )
    expect(await isEligible(id)).toBe(false)
  })
  it('未验证、黑名单、取不到网络和出错都保留标记，条件满足后补上', async () => {
    const id = await account(undefined, false)
    await eligible(id)
    expect(await claim(id, { auto: true })).toEqual({ status: 'unverified' })
    await db.update(user).set({ emailVerified: true }).where(eq(user.id, id))
    await blacklist(['example.test'])
    expect(await claim(id, { auto: true })).toEqual({ status: 'blacklisted' })
    await blacklist('bad')
    await expect(claim(id, { auto: true })).rejects.toThrow()
    await blacklist([])
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(await claim(id, { auto: true, networkHash: null })).toEqual({
      status: 'network_unknown',
    })
    expect(await isEligible(id)).toBe(true)
    expect(await db.select().from(creditGrant).where(eq(creditGrant.workspaceId, id))).toEqual([])
    expect((await claim(id, { auto: true })).status).toBe('granted')
  })
  it('已领过的账号清掉标记', async () => {
    const id = await account()
    await claim(id)
    await eligible(id)
    expect(await claim(id, { auto: true })).toEqual({ status: 'already_claimed' })
    expect(await isEligible(id)).toBe(false)
  })
})

describe('同一网络的份数上限', () => {
  const claims = (hash: string | null) =>
    db
      .select()
      .from(signupBonusIpClaim)
      .where(eq(signupBonusIpClaim.netHash, hash ?? ''))

  it('四个账号同时领取恰好三个到账，被限的没有流水且清掉标记，换网络也不再自动补', async () => {
    const networkHash = await network()
    const accounts = await Promise.all([account(), account(), account(), account()])
    for (const id of accounts) await eligible(id)
    const results = await Promise.all(accounts.map((id) => claim(id, { networkHash, auto: true })))
    expect(results.map((r) => r.status).sort()).toEqual([
      'granted',
      'granted',
      'granted',
      'network_limited',
    ])
    expect(await claims(networkHash)).toHaveLength(3)
    const limited = accounts[results.findIndex((r) => r.status === 'network_limited')] ?? ''
    expect(
      await db.select().from(creditLedger).where(eq(creditLedger.workspaceId, limited)),
    ).toEqual([])
    expect(await isEligible(limited)).toBe(false)
    expect(await claim(limited, { auto: true })).toEqual({ status: 'not_eligible' })
    expect(await claim(limited, { networkHash })).toEqual({ status: 'network_limited' })
    expect((await claim(limited)).status).toBe('granted')
  })
  it('没有发放就不占名额：邮箱已领过、黑名单、发放失败', async () => {
    await perNetwork(1)
    const networkHash = await network()
    const local = newId().replaceAll('-', '')
    await claim(await account(`${local}@gmail.com`))
    const alias = await account(`${local}+x@gmail.com`)
    expect(await claim(alias, { networkHash })).toEqual({ status: 'already_claimed' })
    const failed = await account()
    await expect(
      grantSignupBonus({ db, userId: failed, config: { signupBonusCredits: 0.5 }, networkHash }),
    ).rejects.toThrow()
    expect(await claims(networkHash)).toEqual([])
    expect((await claim(await account(), { networkHash })).status).toBe('granted')
  })
  it('删号后仍占名额，满 30 天后释放', async () => {
    await perNetwork(1)
    const networkHash = await network()
    const first = await account()
    expect((await claim(first, { networkHash })).status).toBe('granted')
    await db.update(organization).set({ deletedAt: new Date() }).where(eq(organization.id, first))
    await db.delete(member).where(eq(member.userId, first))
    await db.delete(user).where(eq(user.id, first))
    const second = await account()
    expect(await claim(second, { networkHash })).toEqual({ status: 'network_limited' })
    const age = (days: number, minutes: number) =>
      db.$client`update signup_bonus_ip_claim
        set created_at = now() - make_interval(days => ${days}, mins => ${minutes})
        where user_id = ${first}`
    await age(SIGNUP_BONUS_NETWORK_WINDOW_DAYS, -5)
    expect(await claim(second, { networkHash })).toEqual({ status: 'network_limited' })
    await age(SIGNUP_BONUS_NETWORK_WINDOW_DAYS, 5)
    expect((await claim(second, { networkHash })).status).toBe('granted')
  })
  it('不限份数时不需要识别网络，也不记录；已存的 0 按默认上限处理', async () => {
    await perNetwork(null)
    const networkHash = await network()
    for (let i = 0; i < 4; i++)
      expect((await claim(await account(), { networkHash })).status).toBe('granted')
    expect((await claim(await account(), { networkHash: null })).status).toBe('granted')
    expect(await claims(networkHash)).toEqual([])
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await perNetwork(0)
    expect((await claim(await account(), { networkHash })).status).toBe('granted')
    expect(await claims(networkHash)).toHaveLength(1)
  })
})

describe('网段摘要清理', () => {
  it('只删过了保留期的，最早优先，不超过每轮上限；异常时间不删，保留期过短整轮不删', async () => {
    const at = (days: number) => new Date(Date.now() - days * 86_400_000)
    const rows = [
      SIGNUP_BONUS_IP_CLAIM_RETENTION_DAYS + 3,
      SIGNUP_BONUS_IP_CLAIM_RETENTION_DAYS + 1,
      SIGNUP_BONUS_IP_CLAIM_RETENTION_DAYS - 1,
    ].map((days) => ({ userId: newId(), netHash: 'a'.repeat(64), createdAt: at(days) }))
    rows.push({ userId: newId(), netHash: 'a'.repeat(64), createdAt: new Date(0) })
    const userIds = rows.map((row) => row.userId)
    ids.push(...userIds)
    await db.insert(signupBonusIpClaim).values(rows)
    const left = async () =>
      (
        await db
          .select({ userId: signupBonusIpClaim.userId })
          .from(signupBonusIpClaim)
          .where(inArray(signupBonusIpClaim.userId, userIds))
      )
        .map((row) => row.userId)
        .sort()
    expect(
      await cleanupSignupBonusIpClaims(db, new Date(), {
        retentionDays: SIGNUP_BONUS_NETWORK_WINDOW_DAYS - 1,
        userIds,
      }),
    ).toMatchObject({ cleared: 0, guard: { tripped: [{ reason: 'retention-too-short' }] } })
    expect(
      await cleanupSignupBonusIpClaims(db, new Date(Date.now() - 10 * 60_000), { userIds }),
    ).toMatchObject({ cleared: 0, guard: { tripped: [{ reason: 'clock-skew' }] } })
    const first = await cleanupSignupBonusIpClaims(db, new Date(), { cap: 1, userIds })
    expect(first).toMatchObject({ cleared: 1, guard: { capReached: true } })
    expect(first.guard.tripped).toContainEqual(
      expect.objectContaining({ reason: 'rows-out-of-range' }),
    )
    expect(await left()).toEqual(userIds.slice(1).sort())
    expect(await cleanupSignupBonusIpClaims(db, new Date(), { userIds })).toMatchObject({
      cleared: 1,
    })
    expect(await left()).toEqual(userIds.slice(2).sort())
  })
})

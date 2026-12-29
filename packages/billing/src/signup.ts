import type { TemplateConfig } from '@saas/config'
import { CreditsError, grant, lockWorkspaceCredits } from '@saas/credits'
import {
  creditGrant,
  type Database,
  dbSettingStore,
  getSetting,
  member,
  organization,
  setting,
  signupBonusIpClaim,
  user,
} from '@saas/db'
import {
  AppError,
  isSignupEmailBlacklisted,
  normalizeSignupEmail,
  parseSignupBonusDomainBlacklist,
  SIGNUP_BONUS_DOMAIN_BLACKLIST_KEY,
} from '@saas/shared'
import { log } from '@saas/shared/log'
import { and, count, eq, gt, isNull, or, sql } from 'drizzle-orm'

export { SIGNUP_BONUS_DOMAIN_BLACKLIST_KEY }

/** 同网络计数的滚动窗口；清理任务的保留期（cron.ts）不得短于它 */
export const SIGNUP_BONUS_NETWORK_WINDOW_DAYS = 30

export type SignupBonusResult =
  | { status: 'granted'; credits: number }
  | {
      status:
        | 'already_claimed'
        | 'unverified'
        | 'blacklisted'
        | 'disabled'
        /** 同一网络在窗口内的份数已满 */
        | 'network_limited'
        /** 限制同网络份数，但取不到访客网络 */
        | 'network_unknown'
        /** 自动补发：账号没有待补发标记（已有账号、已处理过，或并发的另一次刚处理完） */
        | 'not_eligible'
    }

/** 这些结果之后不再自动检查；其余（未验证、黑名单、取不到网络、出错）留到下次登录 */
const SETTLED = new Set<SignupBonusResult['status']>([
  'granted',
  'already_claimed',
  'disabled',
  'network_limited',
])

// 增长名单与删号清理共用同一规范化规则，实现放在 shared，避免 auth 反向依赖 billing。
export { normalizeSignupEmail }

/** 清掉「登录后自动检查注册赠送」的标记；原本就是 false 的账号不写库 */
export async function clearSignupBonusAutoEligible(db: Pick<Database, 'update'>, userId: string) {
  await db
    .update(user)
    .set({ signupBonusAutoEligible: false })
    .where(and(eq(user.id, userId), eq(user.signupBonusAutoEligible, true)))
}

/** 该账号已到账的注册赠送数额；没有领过为 null。个人空间的 id 即用户 id */
export async function getSignupBonusCredits(db: Database, userId: string): Promise<number | null> {
  const [granted] = await db
    .select({ amount: creditGrant.amount })
    .from(creditGrant)
    .where(and(eq(creditGrant.workspaceId, userId), eq(creditGrant.source, 'signup')))
    .limit(1)
  return granted?.amount ?? null
}

/**
 * 注册赠送的唯一发放入口：登录后的自动补发与账户页的手动领取都走这里。
 * No session/cookie email or verified flag is accepted. The database owns eligibility.
 * 锁的顺序固定为 账号 → 用户行 → 个人空间积分 → 网段，网段锁之后不再申请其他账号的锁。
 */
export async function grantSignupBonus(input: {
  db: Database
  userId: string
  config: Pick<TemplateConfig['billing'], 'signupBonusCredits'>
  /** 访客网段的带密钥摘要（signup-network.ts）；null 表示取不到 */
  networkHash: string | null
  /** 登录后的自动补发：只处理仍带待补发标记的账号 */
  auto?: boolean
}): Promise<SignupBonusResult> {
  const { db, userId, config, networkHash, auto = false } = input
  if (config.signupBonusCredits <= 0) {
    // 也清标记：站点以后开启赠送时，不给之前注册的人自动补发
    await clearSignupBonusAutoEligible(db, userId)
    return { status: 'disabled' }
  }
  return db.transaction(async (tx): Promise<SignupBonusResult> => {
    // Same owner lock/order as account deletion: eligibility cannot race deletion.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`owner:${userId}`}, 0))`)
    // 末尾要更新这一行，直接取写锁：先拿共享锁再升级，会与并发事务互等
    const [account] = await tx.select().from(user).where(eq(user.id, userId)).for('no key update')
    if (!account) throw new AppError('USER_NOT_FOUND', 'Account unavailable', { status: 404 })
    if (auto && !account.signupBonusAutoEligible) return { status: 'not_eligible' }
    const result = await claimForAccount(db, tx, account, config.signupBonusCredits, networkHash)
    if (account.signupBonusAutoEligible && SETTLED.has(result.status))
      await clearSignupBonusAutoEligible(tx, userId)
    return result
  })
}

type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0]

async function claimForAccount(
  db: Database,
  tx: Transaction,
  account: typeof user.$inferSelect,
  amount: number,
  networkHash: string | null,
): Promise<SignupBonusResult> {
  const userId = account.id
  const [personal] = await tx
    .select({ id: organization.id })
    .from(organization)
    .innerJoin(member, eq(member.organizationId, organization.id))
    .where(
      and(
        eq(organization.id, userId),
        eq(organization.isPersonal, true),
        isNull(organization.deletedAt),
        eq(member.userId, userId),
        eq(member.role, 'owner'),
      ),
    )
  if (!personal)
    throw new AppError('PERSONAL_WORKSPACE_REQUIRED', 'Personal account unavailable', {
      status: 403,
    })
  if (account.banned)
    throw new AppError('ACCOUNT_UNAVAILABLE', 'Account unavailable', { status: 403 })
  if (!account.emailVerified) return { status: 'unverified' }
  const normalized = normalizeSignupEmail(account.email)
  const [persisted] = await tx
    .select({ value: setting.value })
    .from(setting)
    .where(eq(setting.key, SIGNUP_BONUS_DOMAIN_BLACKLIST_KEY))
  const domains = persisted ? parseSignupBonusDomainBlacklist(persisted.value) : []
  if (isSignupEmailBlacklisted(account.email, domains)) return { status: 'blacklisted' }
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(normalized))
  const sourceRef = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('')
  await lockWorkspaceCredits(tx, personal.id)
  // 一个邮箱一份，一个账号也只有一份（换了邮箱同样算领过）
  const [claimed] = await tx
    .select({ id: creditGrant.id })
    .from(creditGrant)
    .where(
      and(
        eq(creditGrant.source, 'signup'),
        or(eq(creditGrant.sourceRef, sourceRef), eq(creditGrant.workspaceId, personal.id)),
      ),
    )
    .limit(1)
  if (claimed) return { status: 'already_claimed' }

  // 直接读表，不经缓存：后台刚改的份数立即生效
  const limit = await getSetting({ store: dbSettingStore(tx) }, 'billing.signupBonusPerNetwork')
  if (limit !== null) {
    if (!networkHash) {
      // 多半是反向代理没有配好；不带用户信息
      log.warn('billing.signup_bonus.network_unknown')
      return { status: 'network_unknown' }
    }
    // 同一网段串行计数，提交后下一个才能数到
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`signup-net:${networkHash}`}, 0))`,
    )
    const [usage] = await tx
      .select({ count: count() })
      .from(signupBonusIpClaim)
      .where(
        and(
          eq(signupBonusIpClaim.netHash, networkHash),
          gt(
            signupBonusIpClaim.createdAt,
            sql`now() - make_interval(days => ${SIGNUP_BONUS_NETWORK_WINDOW_DAYS}::int)`,
          ),
        ),
      )
    if ((usage?.count ?? 0) >= limit) return { status: 'network_limited' }
  }
  try {
    await grant(
      db,
      {
        workspaceId: personal.id,
        source: 'signup',
        sourceRef,
        amount,
        paymentId: null,
        expiresAt: null,
      },
      tx,
    )
  } catch (error) {
    // The global key may have been concurrently claimed by another workspace.
    if (error instanceof CreditsError && error.code === 'SOURCE_ALREADY_GRANTED') {
      return { status: 'already_claimed' }
    }
    throw error
  }
  // 发放成功才占名额；不限份数时不记录网段
  if (limit !== null && networkHash)
    await tx
      .insert(signupBonusIpClaim)
      .values({ userId, netHash: networkHash })
      .onConflictDoNothing()
  return { status: 'granted', credits: amount }
}

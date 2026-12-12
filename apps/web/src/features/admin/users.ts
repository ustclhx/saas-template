import { isMultiSite, normalizeEmailDomain, type TemplateConfig } from '@saas/config'
import {
  account,
  type Database,
  emailInDomain,
  isCountedUser,
  member,
  organization,
  user,
} from '@saas/db'
import { AppError } from '@saas/shared'
import { and, asc, desc, eq, ilike, inArray, or, sql } from 'drizzle-orm'
import { templateConfig } from '../../server/template-config.ts'
import type { AdminActionScope } from './action.ts'
import { ADMIN_PAGE_SIZE, type AdminSort, adminListSearch, type TestAccountFilter } from './list.ts'
import { optionalAdminSite } from './sites.ts'

const userListFields = {
  id: user.id,
  email: user.email,
  name: user.name,
  role: user.role,
  banned: user.banned,
  createdAt: user.createdAt,
  testAccount: user.testAccount,
}

/** 加上是否计入后台统计（测试账号与管理员不计，见 packages/db/src/metrics.ts） */
const withCounted = <T extends { role: string | null; testAccount: boolean }>(row: T) => ({
  ...row,
  countedInMetrics: isCountedUser(row),
})

export async function listAdminUsers(
  db: Database,
  input: {
    offset?: number
    limit?: number
    q?: string | undefined
    /** 按注册时间排序；用户没有金额，金额排序按时间处理 */
    sort?: AdminSort | undefined
    /** 测试账号筛选：只看或排除；缺省为全部 */
    test?: TestAccountFilter | undefined
    /** 只看邮箱域名等于它或是它子域的账号；不匹配姓名，也不匹配只是前缀相同的域名 */
    emailDomain?: string | undefined
    /** 多站部署时的可选站点筛选 */
    site?: string | undefined
  },
  config: Pick<TemplateConfig, 'sites'> = templateConfig,
) {
  const { offset, q, sort } = adminListSearch(['q', 'sort'])(input)
  const site = optionalAdminSite(input.site, config)
  const multiSite = isMultiSite(config)
  const by = sort?.endsWith('.asc') ? asc : desc
  const limit = input.limit ?? ADMIN_PAGE_SIZE
  const where = and(
    q
      ? or(
          ilike(user.email, `%${q}%`),
          ilike(user.name, `%${q}%`),
          ilike(sql`${user.id}::text`, `%${q}%`),
        )
      : undefined,
    input.test ? eq(user.testAccount, input.test === 'only') : undefined,
    input.emailDomain
      ? emailInDomain(user.email, normalizeEmailDomain(input.emailDomain))
      : undefined,
    site !== undefined ? eq(user.site, site) : undefined,
  )
  const rows = await db
    .select({ ...userListFields, site: user.site })
    .from(user)
    .where(where)
    .orderBy(by(user.createdAt), by(user.id))
    .offset(offset)
    .limit(limit + 1)
  return {
    rows: rows.slice(0, limit).map(({ site: rowSite, ...row }) => ({
      ...withCounted(row),
      ...(multiSite && { site: rowSite }),
    })),
    hasMore: rows.length > limit,
  }
}

export async function adminUserDetail(db: Database, id: string) {
  const [target] = await db
    .select({
      ...userListFields,
      banReason: user.banReason,
      banExpires: user.banExpires,
    })
    .from(user)
    .where(eq(user.id, id))
  if (!target) throw new AppError('NOT_FOUND', 'User not found', { status: 404 })
  const workspaces = await db
    .select({
      id: organization.id,
      name: organization.name,
      role: member.role,
    })
    // biome-ignore lint/plugin: 平台管理员按用户查询其所属的全部空间。
    .from(member)
    .innerJoin(organization, eq(member.organizationId, organization.id))
    .where(eq(member.userId, id))
  const methods = await db
    .select({ provider: account.providerId })
    .from(account)
    .where(eq(account.userId, id))
  return {
    user: withCounted(target),
    workspaces,
    methods: [...new Set(methods.map((m) => m.provider))],
  }
}

/** 一次最多标记的账号数（MCP `users.set_test_account`） */
export const TEST_ACCOUNT_BATCH_MAX = 100

/**
 * 标记或取消测试账号（exclude-test-accounts-from-metrics 决策 8、9），后台用户页与 MCP 共用。
 * 只影响后台统计，已注销账号照常可标；统计由每日汇总按名单变化自动重算，这里不登记任何东西。
 * 任一账号不存在时整批不写；每个账号写一条操作记录，不含邮箱。返回每个账号的新旧值。
 * 正式写入时调用方须把同一批 ID 交给后台写操作包装的 `lockUsers`，与操作者一起按统一顺序加锁。
 */
export async function setTestAccounts(
  { tx, audit }: Pick<AdminActionScope, 'tx' | 'audit'>,
  input: { userIds: readonly string[]; testAccount: boolean },
  dryRun = false,
) {
  // 数据库返回小写 UUID；入参大小写混用时按同一账号去重和比较
  const ids = [...new Set(input.userIds.map((id) => id.toLowerCase()))]
  const query = tx
    .select({ id: user.id, testAccount: user.testAccount })
    .from(user)
    .where(inArray(user.id, ids))
    .orderBy(asc(user.id))
  const found = dryRun ? await query : await query.for('update')
  const known = new Set(found.map((row) => row.id))
  const missing = ids.filter((id) => !known.has(id))
  if (missing.length)
    throw new AppError('NOT_FOUND', `User not found: ${missing.join(', ')}`, { status: 404 })
  const users = found.map((row) => ({
    id: row.id,
    before: row.testAccount,
    after: input.testAccount,
  }))
  if (dryRun) return { users }
  await tx.update(user).set({ testAccount: input.testAccount }).where(inArray(user.id, ids))
  for (const { id, before, after } of users)
    await audit({
      action: 'user.test_account.set',
      targetType: 'user',
      targetId: id,
      meta: { before, after },
    })
  return { users }
}

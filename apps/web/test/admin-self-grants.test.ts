// 「积分发出」口径：不计管理员在后台给自己个人空间的发放；给他人空间的后台发放与注册、购买照常计入。
// 每日汇总、后台概况与 MCP metrics.dashboard 一处核对，并验证迁移 0033 的历史重算。
// 日期选在 2004 年，与共用测试库的其他用例错开。
import { newId } from '@saas/shared'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import migration from '../../../packages/db/migrations/0033_exclude_self_grants.sql?raw'
import { respondToAdminMcp } from '../../../plugins/admin-mcp/src/web/mcp.ts'
import { createAdminApiToken } from '../../../plugins/admin-mcp/src/web/tokens.ts'
import { connectAdminMcpTestClient } from '../../../plugins/admin-mcp/test/client.ts'
import { summarizeDailyMetrics } from '../../jobs/src/cron/metrics-daily.ts'
import { readAdminDashboard } from '../src/features/admin/dashboard.server.ts'
import { templateConfig } from '../src/server/template-config.ts'
import { adminCache, createAdminTestDb } from './admin-test-resources.ts'

vi.mock('@tanstack/react-start', () => ({
  createMiddleware: () => ({ server: () => ({}) }),
  createServerOnlyFn: (fn: unknown) => fn,
}))
vi.mock('../src/plugins.gen.ts', () => ({ default: [] }))

const db = createAdminTestDb()
const DAY = '2004-03-14'
const now = new Date('2004-03-15T05:00:00Z')
const at = `${DAY}T12:00:00Z`
const adminId = newId()
const otherId = newId()
const adminSpace = newId()
const otherSpace = newId()
// 管理员给自己 1,000,000（不计）、给他人 30（计入）、他人注册赠送 5（计入）
const grants = [
  {
    id: newId(),
    space: adminSpace,
    source: 'admin',
    ref: newId(),
    amount: 1_000_000,
    actor: adminId,
  },
  { id: newId(), space: otherSpace, source: 'admin', ref: newId(), amount: 30, actor: adminId },
  { id: newId(), space: otherSpace, source: 'signup', ref: newId(), amount: 5, actor: null },
] as const
const EXPECTED = 35

beforeAll(async () => {
  const sql = db.$client
  for (const [id, role] of [
    [adminId, 'admin'],
    [otherId, 'user'],
  ] as const)
    await sql`insert into "user" (id,name,email,role) values (${id},'SelfGrant',${`${id}@self-grant.test`},${role})`
  for (const [space, owner] of [
    [adminSpace, adminId],
    [otherSpace, otherId],
  ] as const) {
    await sql`insert into organization (id,name,slug,is_personal) values (${space},'SelfGrant',${space},true)`
    await sql`insert into member (id,organization_id,user_id,role) values (${newId()},${space},${owner},'owner')`
  }
  for (const grant of grants) {
    await sql`insert into credit_grant (id,workspace_id,source,source_ref,amount,remaining,created_at,updated_at)
      values (${grant.id},${grant.space},${grant.source},${grant.ref},${grant.amount},${grant.amount},${at},${at})`
    await sql`insert into credit_ledger (id,workspace_id,grant_id,type,delta,ref_type,ref_id,created_at)
      values (${newId()},${grant.space},${grant.id},'grant',${grant.amount},${grant.source},${grant.ref},${at})`
    // 后台发放与流水在同一事务写 credits.adjust 审计，目标是调整 ID（即流水 ref_id）
    if (grant.actor)
      await sql`insert into audit_log (id,actor_user_id,workspace_id,action,target_type,target_id,created_at)
        values (${newId()},${grant.actor},${grant.space},'credits.adjust','credit_adjustment',${grant.ref},${at})`
  }
})

afterAll(async () => {
  const sql = createAdminTestDb('migrator').$client
  const spaces = [adminSpace, otherSpace]
  await sql`delete from metrics_daily where day=${DAY}`
  await sql`delete from audit_log where workspace_id in ${sql(spaces)} or actor_user_id=${adminId}`
  await sql`delete from admin_api_token where user_id=${adminId}`
  await sql`delete from credit_ledger where workspace_id in ${sql(spaces)}`
  await sql`delete from credit_grant where workspace_id in ${sql(spaces)}`
  await sql`delete from member where organization_id in ${sql(spaces)}`
  await sql`delete from organization where id in ${sql(spaces)}`
  await sql`delete from "user" where id in ${sql([adminId, otherId])}`
})

const granted = async () =>
  Number(
    (
      await db.$client<
        { credits: string }[]
      >`select credits_granted as credits from metrics_daily where day=${DAY}`
    )[0]?.credits,
  )

describe('积分发出不计管理员给自己个人空间的发放', () => {
  it('每日汇总、后台概况与 MCP 概况只排除管理员给自己的那笔', async () => {
    await summarizeDailyMetrics(db, DAY)
    expect(await granted()).toBe(EXPECTED)

    const dashboard = await readAdminDashboard(db, { range: 7 }, now)
    expect(dashboard.series.at(-1)).toMatchObject({ start: DAY, creditsGranted: EXPECTED })

    if (!templateConfig.plugins['admin-mcp']) return
    // MCP 概况按当前时间取区间：把 Date 固定到汇总日次日，走真实的令牌与 MCP 请求
    vi.setSystemTime(now)
    try {
      const { token } = await createAdminApiToken(db, adminId, {
        name: 'self-grant',
        scopes: ['admin:read'],
      })
      const url = new URL('https://mcp.example.test/api/admin/mcp')
      const runtime = {
        db,
        config: { APP_URL: url.origin },
        cache: adminCache,
        rateLimiter: { limit: async () => ({ success: true }) },
        requestMeta: { requestId: 'self-grant', clientIp: null },
        ai: { available: false as const },
      }
      const client = await connectAdminMcpTestClient(url, token, (input, init) =>
        respondToAdminMcp(new Request(input, init), () => runtime),
      )
      const result = await client.callTool({ name: 'metrics.dashboard', arguments: { range: 7 } })
      await client.close()
      expect(result.isError).toBeFalsy()
      const series = (result.structuredContent as typeof dashboard).series
      expect(series.at(-1)).toMatchObject({ start: DAY, creditsGranted: EXPECTED })
    } finally {
      vi.useRealTimers()
    }
  })

  it('迁移 0033 把按旧口径存下的历史行重算为新口径，重复执行结果相同', async () => {
    const sql = db.$client
    const recompute = migration
      .split('--> statement-breakpoint')
      .find((part) => part.includes('UPDATE "metrics_daily"'))
    if (!recompute) throw new Error('0033 迁移缺少历史重算语句')
    await summarizeDailyMetrics(db, DAY)
    // 旧口径：三笔全计
    await sql`update metrics_daily set credits_granted = ${1_000_035} where day=${DAY}`
    await sql.unsafe(recompute)
    expect(await granted()).toBe(EXPECTED)
    await sql.unsafe(recompute)
    expect(await granted()).toBe(EXPECTED)
  })
})

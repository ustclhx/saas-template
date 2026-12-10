// 「积分发出」口径：不计管理员在后台给自己个人空间的发放；管理员给其他管理员或普通用户的个人空间、
// 给自己所在的团队空间、注册赠送、缺审计的发放照常计入，负数调整本来就不算发出。
// 后台发放走真实写入口（runAdminAction + adjustAdminCredits，含一次幂等重放），再把这批记录挪到
// 1991 年的固定日期，核对每日汇总、后台概况、MCP metrics.dashboard 与按指标版本的补算。
import { adminStepUp, creditLedger, METRICS_VERSION, session } from '@saas/db'
import { newId } from '@saas/shared'
import { inArray } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { respondToAdminMcp } from '../../../plugins/admin-mcp/src/web/mcp.ts'
import { createAdminApiToken } from '../../../plugins/admin-mcp/src/web/tokens.ts'
import { connectAdminMcpTestClient } from '../../../plugins/admin-mcp/test/client.ts'
import { backfillDailyMetrics, summarizeDailyMetrics } from '../../jobs/src/cron/metrics-daily.ts'
import { type AdminActionContext, runAdminAction } from '../src/features/admin/action.ts'
import { adjustAdminCredits } from '../src/features/admin/credits.ts'
import { readAdminDashboard } from '../src/features/admin/dashboard.server.ts'
import { templateConfig } from '../src/server/template-config.ts'
import { adminCache, createAdminTestDb } from './admin-test-resources.ts'

vi.mock('@tanstack/react-start', () => ({
  createMiddleware: () => ({ server: () => ({}) }),
  createServerOnlyFn: (fn: unknown) => fn,
}))
vi.mock('../src/plugins.gen.ts', () => ({ default: [] }))

const db = createAdminTestDb()
const DAY = '1991-03-14'
const WINDOW_START = '1990-12-15'
const now = new Date('1991-03-15T05:00:00Z')
const at = `${DAY}T12:00:00Z`
// 个人空间的 ID 就是所有者的用户 ID（packages/auth 建个人空间的约定）
const adminA = newId()
const adminB = newId()
const userC = newId()
const team = newId()
const spaces = [adminA, adminB, userC, team]
const sessionId = newId()
// 计入：A 给管理员 B 的个人空间 30、A 给自己的团队空间 7、C 注册赠送 5、A 个人空间里缺审计的后台发放 11、
// A 个人空间里来源为空的旧调整 99（ref_id 恰与自我发放的审计相同）
const EXPECTED = 30 + 7 + 5 + 11 + 99

async function adminGrant(workspaceId: string, amount: number, adjustmentId = newId()) {
  const context: AdminActionContext = {
    db,
    admin: { id: adminA },
    session: { id: sessionId, userId: adminA },
  }
  const data = {
    kind: 'grant' as const,
    adjustmentId,
    workspaceId,
    amount,
    expiresAt: null,
    reason: 'self-grant metrics test',
  }
  return runAdminAction(context, 'credits.adjust', (scope) => adjustAdminCredits(scope, data))
}

beforeAll(async () => {
  const sql = db.$client
  for (const [id, role] of [
    [adminA, 'admin'],
    [adminB, 'admin'],
    [userC, 'user'],
  ] as const) {
    await sql`insert into "user" (id,name,email,role) values (${id},'SelfGrant',${`${id}@self-grant.test`},${role})`
    await sql`insert into organization (id,name,slug,is_personal) values (${id},'SelfGrant',${id},true)`
    await sql`insert into member (id,organization_id,user_id,role) values (${newId()},${id},${id},'owner')`
  }
  await sql`insert into organization (id,name,slug,is_personal) values (${team},'SelfGrant team',${team},false)`
  await sql`insert into member (id,organization_id,user_id,role) values (${newId()},${team},${adminA},'owner')`
  await db.insert(session).values({
    id: sessionId,
    token: sessionId,
    userId: adminA,
    expiresAt: new Date(Date.now() + 3_600_000),
  })
  await db.insert(adminStepUp).values({
    sessionId,
    userId: adminA,
    method: 'password',
    verifiedAt: new Date(),
    expiresAt: new Date(Date.now() + 600_000),
  })

  // 真实后台写入口：给自己 1,000,000（不计）并重放一次，给管理员 B 30，给团队空间 7
  const self = newId()
  expect(await adminGrant(adminA, 1_000_000, self)).toEqual({ replayed: false })
  expect(await adminGrant(adminA, 1_000_000, self)).toEqual({ replayed: true })
  await adminGrant(adminB, 30)
  await adminGrant(team, 7)
  // 其余发放直接写流水：注册赠送、缺审计的后台发放、负数调整、来源为空的旧调整（计入），
  // 以及有审计的正向自我调整（不计）
  for (const [workspaceId, type, delta, refType, refId] of [
    [userC, 'grant', 5, 'signup', newId()],
    [adminA, 'grant', 11, 'admin', newId()],
    [adminA, 'adjust', -40, 'admin', newId()],
    [adminA, 'adjust', 99, null, self],
    [adminA, 'adjust', 500, 'admin', self],
  ] as const)
    await sql`insert into credit_ledger (id,workspace_id,type,delta,ref_type,ref_id)
      values (${newId()},${workspaceId},${type},${delta},${refType},${refId})`
  // 重放没有多写流水：三笔后台发放加五条直接写入
  expect(
    await db.select().from(creditLedger).where(inArray(creditLedger.workspaceId, spaces)),
  ).toHaveLength(8)

  // 挪到固定日期，与共用测试库的其他数据错开
  const migrator = createAdminTestDb('migrator').$client
  await migrator`update credit_ledger set created_at=${at} where workspace_id in ${migrator(spaces)}`
  await migrator`update credit_grant set created_at=${at}, updated_at=${at} where workspace_id in ${migrator(spaces)}`
  await migrator`update audit_log set created_at=${at} where workspace_id in ${migrator(spaces)}`
})

afterAll(async () => {
  const sql = createAdminTestDb('migrator').$client
  await sql`delete from metrics_daily where day >= ${WINDOW_START} and day <= ${DAY}`
  await sql`delete from admin_api_token where user_id=${adminA}`
  await sql`delete from audit_log where workspace_id in ${sql(spaces)} or actor_user_id=${adminA}`
  await sql`delete from credit_ledger where workspace_id in ${sql(spaces)}`
  await sql`delete from credit_grant where workspace_id in ${sql(spaces)}`
  await sql`delete from session where id=${sessionId}`
  await sql`delete from member where organization_id in ${sql(spaces)}`
  await sql`delete from organization where id in ${sql(spaces)}`
  await sql`delete from "user" where id in ${sql([adminA, adminB, userC])}`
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
      const { token } = await createAdminApiToken(db, adminA, {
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

  it('管理员删号后成员关系没了、个人空间已删，给自己的那笔仍不计', async () => {
    const sql = createAdminTestDb('migrator').$client
    await sql`delete from member where organization_id=${adminA}`
    await sql`update organization set deleted_at=now() where id=${adminA}`
    await summarizeDailyMetrics(db, DAY)
    expect(await granted()).toBe(EXPECTED)
  })

  it('第 2 版旧行由补算按新口径重算，只改可重算列', async () => {
    const sql = db.$client
    // 自建滚动部署期间旧版本任务写回的旧口径行（后台发放全计），不依赖前面的用例
    await sql`delete from metrics_daily where day=${DAY}`
    const [fixture] = await sql<{ day: string }[]>`
      insert into metrics_daily (day,registrations,total_users,total_workspaces,paid_workspaces,mrr_by_currency,
        credits_consumed,overage_absorbed,overage_by_model,text_completed,text_failed,text_aborted,
        credits_granted,metrics_version,data_through)
      values (${DAY},0,0,0,99,'{}'::jsonb,0,0,'{}'::jsonb,0,0,0,${EXPECTED + 1_500_000},${METRICS_VERSION - 1},
        ${`${DAY}T23:59:59Z`})
      returning to_char(day,'YYYY-MM-DD') as day`
    expect(fixture).toEqual({ day: DAY })
    while ((await backfillDailyMetrics(db, DAY)) > 0);
    const [row] = await sql<
      { credits_granted: string; paid_workspaces: number; metrics_version: number }[]
    >`select credits_granted, paid_workspaces, metrics_version from metrics_daily where day=${DAY}`
    expect(row).toEqual({
      credits_granted: String(EXPECTED),
      paid_workspaces: 99,
      metrics_version: METRICS_VERSION,
    })
  })
})

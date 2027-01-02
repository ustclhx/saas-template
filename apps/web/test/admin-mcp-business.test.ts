import { account, auditLog, member, metricsDaily, organization, user } from '@saas/db'
import { newId } from '@saas/shared'
import { eq, inArray } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { respondToAdminMcp } from '../../../plugins/admin-mcp/src/web/mcp.ts'
import { createAdminApiToken } from '../../../plugins/admin-mcp/src/web/tokens.ts'
import { connectAdminMcpTestClient } from '../../../plugins/admin-mcp/test/client.ts'
import { listAuditLogs } from '../src/features/admin/audit.ts'
import { readAdminDashboard } from '../src/features/admin/dashboard.server.ts'
import { readAdminMetrics } from '../src/features/admin/metrics.ts'
import { adminUserDetail, listAdminUsers } from '../src/features/admin/users.ts'
import {
  getAdminWorkspaceCreditLedger,
  listAdminWorkspaces,
} from '../src/features/admin/workspaces.ts'
import { listAdminPurchases } from '../src/features/billing/admin-data.ts'
import { templateConfig } from '../src/server/template-config.ts'
import { adminCache, createAdminTestDb } from './admin-test-resources.ts'

vi.mock('@tanstack/react-start', () => ({
  createMiddleware: () => ({ server: () => ({}) }),
  createServerOnlyFn: (fn: unknown) => fn,
}))
// 插件 web 入口含 server function，节点测试环境加载不了；待处理的插件项另有单测（admin-dashboard.test.ts）
vi.mock('../src/plugins.gen.ts', () => ({ default: [] }))

const fixture = newId()
const adminId = newId()
const userId = newId()
const active = newId()
const deleted = newId()
const planId = newId()
const priceId = newId()
const date = '2066-11-25'
const at = new Date(`${date}T12:00:00Z`)
const userEmail = `${userId}@${fixture}.test`
const url = new URL('https://mcp.example.test/api/admin/mcp')

describe.skipIf(!templateConfig.plugins['admin-mcp'])('管理员 MCP 只读业务工具', () => {
  const db = createAdminTestDb()
  let client: Awaited<ReturnType<typeof connectAdminMcpTestClient>>
  let insertedMetrics = false
  const runtime = {
    db,
    config: { APP_URL: url.origin },
    cache: adminCache,
    rateLimiter: { limit: async () => ({ success: true }) },
    requestMeta: { requestId: fixture, clientIp: null },
    ai: { available: false as const },
  }

  beforeAll(async () => {
    await db.transaction(async (tx) => {
      await tx.insert(user).values([
        { id: adminId, email: `${adminId}@${fixture}.test`, name: fixture, role: 'admin' },
        { id: userId, email: userEmail, name: fixture, twoFactorEnabled: true },
      ])
      await tx.insert(organization).values([
        { id: active, name: fixture, slug: active, metadata: 'hidden workspace metadata' },
        { id: deleted, name: fixture, slug: deleted, deletedAt: at },
      ])
      await tx.insert(member).values([
        { id: newId(), userId, organizationId: active, role: 'owner' },
        { id: newId(), userId, organizationId: deleted, role: 'member' },
      ])
      await tx.insert(account).values({
        id: newId(),
        userId,
        providerId: 'google',
        accountId: fixture,
        accessToken: 'hidden account token',
      })
      await tx.insert(auditLog).values([
        {
          actorUserId: userId,
          workspaceId: active,
          action: fixture,
          createdAt: at,
          meta: { detail: 'visible' },
        },
        {
          actorUserId: userId,
          workspaceId: deleted,
          action: fixture,
          targetType: 'setting',
          targetId: 'operations.discordWebhookUrl',
          createdAt: at,
          meta: {
            oldValue: 'legacy secret',
            newValue: 'legacy secret',
            tokenHash: 'hidden token hash',
            detail: 'visible',
          },
        },
      ])
    })
    const [metric] = await db
      .insert(metricsDaily)
      .values({
        day: date,
        registrations: 2,
        totalUsers: 12,
        totalWorkspaces: 6,
        paidWorkspaces: 2,
        mrrByCurrency: { USD: 3000 },
        creditsConsumed: 100,
        overageAbsorbed: 20,
        overageByModel: { fixture: 20 },
        textCompleted: 8,
        textFailed: 2,
        textAborted: 0,
        dataThrough: at,
      })
      .onConflictDoNothing()
      .returning({ day: metricsDaily.day })
    insertedMetrics = metric !== undefined
    expect(insertedMetrics).toBe(true)
    const { token } = await createAdminApiToken(db, adminId, {
      name: fixture,
      scopes: ['admin:read'],
    })
    client = await connectAdminMcpTestClient(url, token, (input, init) =>
      respondToAdminMcp(new Request(input, init), () => runtime),
    )
  })

  afterAll(async () => {
    await client?.close()
    const migrator = createAdminTestDb('migrator')
    await migrator.delete(auditLog).where(inArray(auditLog.actorUserId, [adminId, userId]))
    if (insertedMetrics) await migrator.delete(metricsDaily).where(eq(metricsDaily.day, date))
    const sql = db.$client
    await sql`delete from credit_ledger where workspace_id in (${active}, ${deleted})`
    await sql`delete from credit_grant where workspace_id in (${active}, ${deleted})`
    await sql`delete from purchase where workspace_id in (${active}, ${deleted})`
    await sql`delete from plan_price where id=${priceId}`
    await sql`delete from plan where id=${planId}`
    await db.delete(member).where(eq(member.userId, userId))
    await db.delete(account).where(eq(account.userId, userId))
    await db.delete(organization).where(inArray(organization.id, [active, deleted]))
    await db.delete(user).where(inArray(user.id, [adminId, userId]))
    await Promise.all([db.$client.end(), migrator.$client.end()])
  })

  async function call(name: string, args: Record<string, unknown>) {
    const result = await client.callTool({ name, arguments: args })
    expect(result.isError).toBeFalsy()
    return result.structuredContent
  }

  it('复用用户与空间查找、投影和分页，公开工具的页大小上限为 50', async () => {
    const result = await call('users.search', { q: fixture, limit: 1, offset: 1 })
    expect(result).toEqual(
      JSON.parse(JSON.stringify(await listAdminUsers(db, { q: fixture, limit: 1, offset: 1 }))),
    )
    expect(result).toEqual({
      rows: [
        {
          id: adminId,
          email: `${adminId}@${fixture}.test`,
          name: fixture,
          role: 'admin',
          banned: false,
          createdAt: expect.any(String),
          testAccount: false,
          countedInMetrics: false,
        },
      ],
      hasMore: false,
    })
    const detail = await call('users.get', { id: userId })
    expect(detail).toEqual(JSON.parse(JSON.stringify(await adminUserDetail(db, userId))))
    expect(detail).toMatchObject({
      methods: ['google'],
      workspaces: expect.arrayContaining([
        { id: active, name: fixture, role: 'owner' },
        { id: deleted, name: fixture, role: 'member' },
      ]),
    })
    expect(detail).not.toHaveProperty('user.twoFactorEnabled')
    const spaces = await call('workspaces.list', { q: fixture, status: 'deleted' })
    expect(spaces).toEqual(
      JSON.parse(JSON.stringify(await listAdminWorkspaces(db, { q: fixture, status: 'deleted' }))),
    )
    expect(spaces).toEqual({
      rows: [
        {
          id: deleted,
          name: fixture,
          slug: deleted,
          isPersonal: false,
          deletedAt: at.toISOString(),
        },
      ],
      hasMore: false,
    })
    expect(await client.callTool({ name: 'users.search', arguments: { limit: 51 } })).toMatchObject(
      { isError: true },
    )
  })

  it('批量标记测试账号：预览不写、缺一个整批不写、只读令牌被拒，标记后可筛选', async () => {
    const args = { userIds: [adminId, userId], testAccount: true }
    expect(
      await client.callTool({ name: 'users.set_test_account', arguments: args }),
    ).toMatchObject({ isError: true, structuredContent: { error: { code: 'INSUFFICIENT_SCOPE' } } })
    const { token } = await createAdminApiToken(db, adminId, {
      name: `${fixture}-write`,
      scopes: ['admin:read', 'admin:write'],
    })
    const writer = await connectAdminMcpTestClient(url, token, (input, init) =>
      respondToAdminMcp(new Request(input, init), () => runtime),
    )
    const set = (input: Record<string, unknown>) =>
      writer.callTool({ name: 'users.set_test_account', arguments: input })
    const marked = async () =>
      (
        (await call('users.search', { q: fixture, testAccount: true })) as {
          rows: { id: string }[]
        }
      ).rows.map((row) => row.id)
    try {
      const changes = (after: boolean) =>
        [adminId, userId].sort().map((id) => ({ id, before: !after, after }))
      expect((await set({ ...args, dryRun: true })).structuredContent).toEqual({
        users: changes(true),
        dryRun: true,
      })
      const missing = newId()
      expect((await set({ ...args, userIds: [userId, missing] })).structuredContent).toEqual({
        error: { code: 'NOT_FOUND', message: expect.stringContaining(missing) },
      })
      expect((await set({ ...args, userIds: [] })).isError).toBe(true)
      expect(await marked()).toEqual([])

      // 直接执行，不走管理员确认；每个账号一条操作记录
      expect((await set(args)).structuredContent).toEqual({ users: changes(true), dryRun: false })
      expect((await marked()).sort()).toEqual([adminId, userId].sort())
      expect(await call('users.search', { q: fixture, testAccount: false })).toMatchObject({
        rows: [],
      })
      const audits = await db
        .select({ targetId: auditLog.targetId, meta: auditLog.meta })
        .from(auditLog)
        .where(eq(auditLog.action, 'user.test_account.set'))
      for (const id of [adminId, userId])
        expect(audits.filter((row) => row.targetId === id)).toEqual([
          {
            targetId: id,
            meta: expect.objectContaining({ before: false, after: true, via: 'mcp' }),
          },
        ])
      expect((await set({ ...args, testAccount: false })).structuredContent).toEqual({
        users: changes(false),
        dryRun: false,
      })
    } finally {
      await db.update(user).set({ testAccount: false }).where(inArray(user.id, args.userIds))
      await writer.close()
    }
  })

  it.skipIf(!templateConfig.billing.enabled || !templateConfig.credits.enabled)(
    '订单过滤与流水分页先按空间隔离，再返回后台投影',
    async () => {
      const sql = db.$client
      // 使用独立套餐避免依赖种子数据，订单原始载荷与流水备注仅用于检验投影。
      await sql`insert into plan(id,key,name,type,credits,features) values(${planId},${fixture},'MCP fixture','credit_pack',5,'{"models":[],"maxConcurrentTasks":1,"maxSeats":1,"storageGb":1,"publicApi":false,"priorityQueue":false,"watermark":false}'::jsonb)`
      await sql`insert into plan_price(id,plan_id,provider,provider_price_id,amount,currency) values(${priceId},${planId},'stripe',${fixture},500,'USD')`
      for (const workspaceId of [active, deleted]) {
        await sql`insert into purchase(id,workspace_id,user_id,plan_id,plan_price_id,provider,provider_order_id,status,amount,currency,raw,created_at)
        values(${newId()},${workspaceId},${userId},${planId},${priceId},'stripe',${workspaceId},'paid',500,'USD','{"private":true}'::jsonb,${at.toISOString()})`
      }
      for (const [workspaceId, type, delta, purpose] of [
        [active, 'grant', 1, null],
        [active, 'consume', -1, 'report-full'],
        [deleted, 'grant', 3, null],
      ] as const) {
        await sql`insert into credit_ledger(id,workspace_id,type,delta,purpose,note,created_at)
        values(${newId()},${workspaceId},${type},${delta},${purpose},'internal note',${at.toISOString()})`
      }
      const orders = await call('orders.list', { workspaceId: deleted })
      const json = (value: unknown) => JSON.parse(JSON.stringify(value))
      expect(orders).toEqual(
        json(await listAdminPurchases(db, { workspaceId: deleted, offset: 0 })),
      )
      // 旧参数调用：行只多出付款人邮箱与创建时间
      expect(orders).toMatchObject({
        rows: [
          {
            workspaceId: deleted,
            amount: 500,
            payerEmail: userEmail,
            createdAt: at.toISOString(),
          },
        ],
        hasMore: false,
      })
      const allOrders = await call('orders.list', { limit: 2 })
      expect(allOrders).toEqual(json(await listAdminPurchases(db, { offset: 0, limit: 2 })))
      // 按付款人邮箱搜索、按状态筛选、按金额排序
      const byEmail = (await call('orders.list', { q: fixture, sort: 'amount_asc' })) as {
        rows: { workspaceId: string }[]
      }
      expect(byEmail.rows.map((row) => row.workspaceId).sort()).toEqual([active, deleted].sort())
      expect(await call('orders.list', { q: fixture, status: 'refunded' })).toEqual({
        rows: [],
        hasMore: false,
      })
      expect(allOrders).toMatchObject({
        rows: expect.arrayContaining([
          expect.objectContaining({ workspaceId: active }),
          expect.objectContaining({ workspaceId: deleted }),
        ]),
      })
      const first = await call('credits.ledger', { workspaceId: active, limit: 1 })
      const second = await call('credits.ledger', { workspaceId: active, limit: 1, offset: 1 })
      const page = await getAdminWorkspaceCreditLedger(db, active)
      const [latest, oldest] = JSON.parse(JSON.stringify(page.items))
      expect(first).toEqual({ rows: [latest], hasMore: true })
      expect(second).toEqual({ rows: [oldest], hasMore: false })
      expect(oldest).toEqual({
        id: expect.any(String),
        createdAt: at.toISOString(),
        type: 'grant',
        delta: 1,
        grantId: null,
        purpose: null,
      })
      expect(latest).toMatchObject({ type: 'consume', delta: -1, purpose: 'report-full' })

      // 批次列表同样按空间隔离，并可按状态筛选；收回时的 grantId 取自这里
      const grantIds = { active: newId(), revoked: newId(), other: newId() }
      for (const [id, workspaceId, status] of [
        [grantIds.active, active, 'active'],
        [grantIds.revoked, active, 'revoked'],
        [grantIds.other, deleted, 'active'],
      ] as const) {
        await sql`insert into credit_grant(id,workspace_id,source,source_ref,amount,remaining,status)
        values(${id},${workspaceId},'admin',${`${fixture}-${id}`},10,${status === 'active' ? 7 : 0},${status})`
      }
      expect(await call('credits.grants', { workspaceId: active })).toMatchObject({
        rows: expect.arrayContaining([
          expect.objectContaining({ id: grantIds.active, amount: 10, remaining: 7 }),
          expect.objectContaining({ id: grantIds.revoked, status: 'revoked' }),
        ]),
        hasMore: false,
      })
      const activeOnly = (await call('credits.grants', {
        workspaceId: active,
        status: 'active',
      })) as { rows: { id: string }[] }
      expect(activeOnly.rows.map(({ id }) => id)).toEqual([grantIds.active])
    },
  )

  it('审计匹配后台筛选并遮蔽旧记录的密钥，指标只返回看板聚合', async () => {
    const filter = { actor: userEmail, action: fixture, from: date, to: date, offset: 0 }
    const safe = await call('audit.list', { ...filter, workspaceId: active })
    expect(safe).toEqual(
      JSON.parse(JSON.stringify(await listAuditLogs(db, { ...filter, workspaceId: active }))),
    )
    const audits = await call('audit.list', filter)
    expect(audits).toMatchObject({
      rows: expect.arrayContaining([
        expect.objectContaining({ log: expect.objectContaining({ workspaceId: active }) }),
        expect.objectContaining({
          log: expect.objectContaining({
            workspaceId: deleted,
            meta: {
              oldValue: '[REDACTED]',
              newValue: '[REDACTED]',
              tokenHash: '[REDACTED]',
              detail: 'visible',
            },
          }),
        }),
      ]),
      hasMore: false,
    })
    const metrics = await call('metrics.summary', { from: date, to: date })
    const { rows, latest, ...summary } = await readAdminMetrics(db, { from: date, to: date })
    expect(metrics).toEqual({
      ...summary,
      dayCount: rows.length,
      latest: {
        paidWorkspaces: 2,
        mrrByCurrency: { USD: 3000 },
        dataThrough: at.toISOString(),
        computedAt: latest?.computedAt.toISOString(),
      },
    })
  })

  it('漏斗未核实时概况的后两步为 null（不是 0），调用方按缺值处理', async () => {
    const migrator = createAdminTestDb('migrator')
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10)
    // 区间内一行没刷新过漏斗（funnel_through 为空）：后两步与付费转化都不能当 0
    const [row] = await migrator
      .insert(metricsDaily)
      .values({
        day: yesterday,
        registrations: 3,
        totalUsers: 3,
        totalWorkspaces: 3,
        paidWorkspaces: 0,
        mrrByCurrency: {},
        creditsConsumed: 0,
        overageAbsorbed: 0,
        overageByModel: {},
        textCompleted: 0,
        textFailed: 0,
        textAborted: 0,
        dataThrough: new Date(),
      })
      .onConflictDoNothing()
      .returning({ day: metricsDaily.day })
    expect(row).toBeDefined()
    try {
      const dashboard = (await call('metrics.dashboard', { range: 7 })) as {
        funnel: { registered: number; activated: number | null; paid: number | null }
        kpis: { paidConversion: { value: number | null } }
      }
      expect(dashboard.funnel).toMatchObject({ activated: null, paid: null })
      expect(dashboard.funnel.registered).toBeGreaterThanOrEqual(3)
      expect(dashboard.kpis.paidConversion.value).toBeNull()
    } finally {
      // 不在这里关连接：createAdminTestDb 按角色复用同一个客户端，afterAll 的收尾还要用
      await migrator.delete(metricsDaily).where(eq(metricsDaily.day, yesterday))
    }
  })

  it('只读令牌可取概况数据与待处理计数，概况与后台同一份且不含邮箱和用户编号', async () => {
    const dashboard = await call('metrics.dashboard', { range: 30 })
    expect(dashboard).toEqual(
      JSON.parse(JSON.stringify(await readAdminDashboard(db, { range: 30 }))),
    )
    const text = JSON.stringify(dashboard)
    for (const secret of [userEmail, userId, adminId, '@']) expect(text).not.toContain(secret)
    const pending = (await call('ops.pending', {})) as { items: { id: string }[] }
    expect(pending.items.map((item) => item.id)).toEqual(
      templateConfig.billing.enabled ? ['refunds'] : [],
    )
    expect(
      await client.callTool({ name: 'metrics.dashboard', arguments: { range: 14 } }),
    ).toMatchObject({
      isError: true,
    })
  })
})

import { defineTemplateConfig, UNASSIGNED_SITE } from '@saas/config'
import { grant, lockWorkspaceCredits } from '@saas/credits'
import {
  auditLog,
  funnelCheckText,
  METRICS_VERSION,
  member,
  metricsCohortWeekly,
  metricsCohortWeeklySite,
  metricsDaily,
  metricsDailySite,
  organization,
  payment,
  plan,
  planPrice,
  populationDigests,
  purchase,
  refundRequest,
  user,
} from '@saas/db'
import { newId } from '@saas/shared'
import { eq, inArray } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { respondToAdminMcp } from '../../../plugins/admin-mcp/src/web/mcp.ts'
import { createAdminApiToken } from '../../../plugins/admin-mcp/src/web/tokens.ts'
import { creditsAdjust } from '../../../plugins/admin-mcp/src/web/tools/credits.ts'
import { connectAdminMcpTestClient } from '../../../plugins/admin-mcp/test/client.ts'
import { runAdminAction } from '../src/features/admin/action.ts'
import { listAuditLogs } from '../src/features/admin/audit.ts'
import { confirmPendingAction } from '../src/features/admin/confirmations/service.ts'
import { adjustAdminCredits } from '../src/features/admin/credits.ts'
import {
  readAdminDashboard,
  readAdminDashboardBySite,
  readAdminPending,
  readAdminPendingScoped,
} from '../src/features/admin/dashboard.server.ts'
import { allSitePending } from '../src/features/admin/dashboard-sites.ts'
import { listAdminUsers } from '../src/features/admin/users.ts'
import { listAdminWorkspaces } from '../src/features/admin/workspaces.ts'
import { listAdminPurchases } from '../src/features/billing/admin-data.ts'
import type { AdminPendingDecl, WebPluginRegistration } from '../src/features/plugins/contract.ts'
import { templateConfig as defaultConfig } from '../src/server/template-config.ts'
import { adminCache, createAdminTestDb } from './admin-test-resources.ts'
import { deleteStepUpSessions, stepUpSession } from './step-up-fixtures.ts'

// 禁用可选插件时也要检查待处理项的类型，夹具只引用核心后台的文案和路由。
const pendingLink = vi.hoisted(() => ({ label: 'admin_nav_audit', to: '/admin/audit' }) as const)

vi.mock('@tanstack/react-start', () => ({
  createMiddleware: () => ({ server: () => ({}) }),
  createServerOnlyFn: (fn: unknown) => fn,
}))
vi.mock('../src/plugins.gen.ts', () => ({
  default: [
    {
      id: 'admin-mcp',
      entry: {
        adminPending: [
          {
            id: 'confirmations',
            ...pendingLink,
            order: 40,
            search: { offset: 0 },
            scope: 'deployment',
            count: async () => 2,
          },
        ],
      },
    },
  ] satisfies WebPluginRegistration[],
}))

const multiConfig = defineTemplateConfig({
  app: defaultConfig.app,
  sites: {
    alpha: {
      hosts: ['alpha.example.com'],
      name: 'Alpha',
      names: { en: 'Alpha', zh: '站点甲' },
    },
    beta: {
      hosts: ['beta.example.com'],
      name: 'Beta',
      names: { en: 'Beta', zh: '站点乙' },
    },
  },
})

const fixture = newId()
const adminId = newId()
const userAlpha = newId()
const userBeta = newId()
const wsAlpha = newId()
const wsBeta = newId()
const planId = newId()
const priceId = newId()
const purchaseAlpha = newId()
const purchaseBeta = newId()
const paymentAlpha = newId()
const paymentBeta = newId()
const refundAlpha = newId()
const day = '2006-08-14'
const now = new Date('2006-08-15T06:00:00Z')
const dayThrough = new Date('2006-08-15T00:00:00Z')
const at = new Date(`${day}T10:00:00Z`)
const mcpUrl = new URL('https://mcp.example.test/api/admin/mcp')

describe.skipIf(!defaultConfig.plugins['admin-mcp'])('多站后台服务与 MCP 端到端契约', () => {
  const db = createAdminTestDb()
  let readClientSingle: Awaited<ReturnType<typeof connectAdminMcpTestClient>>
  let readClientMulti: Awaited<ReturnType<typeof connectAdminMcpTestClient>>
  let writeClientMulti: Awaited<ReturnType<typeof connectAdminMcpTestClient>>

  const baseRuntime = {
    db,
    config: { APP_URL: mcpUrl.origin },
    cache: adminCache,
    rateLimiter: { limit: async () => ({ success: true }) },
    requestMeta: { requestId: fixture, clientIp: null },
    ai: { available: false as const },
  }

  beforeAll(async () => {
    await db.transaction(async (tx) => {
      await tx.insert(user).values([
        {
          id: adminId,
          email: `${adminId}@${fixture}.test`,
          name: `${fixture}-admin`,
          role: 'admin',
          site: 'alpha',
          createdAt: at,
        },
        {
          id: userAlpha,
          email: `a-${userAlpha}@${fixture}.invalid`,
          name: `${fixture}-alpha`,
          site: 'alpha',
          createdAt: at,
        },
        {
          id: userBeta,
          email: `b-${userBeta}@${fixture}.invalid`,
          name: `${fixture}-beta`,
          site: 'beta',
          createdAt: at,
        },
      ])
      await tx.insert(organization).values([
        { id: wsAlpha, name: `${fixture}-ws-a`, slug: `ms-a-${wsAlpha.slice(-8)}`, site: 'alpha' },
        { id: wsBeta, name: `${fixture}-ws-b`, slug: `ms-b-${wsBeta.slice(-8)}`, site: 'beta' },
      ])
      await tx.insert(member).values([
        { id: newId(), organizationId: wsAlpha, userId: userAlpha, role: 'owner' },
        { id: newId(), organizationId: wsBeta, userId: userBeta, role: 'owner' },
      ])
      await tx.insert(plan).values({
        id: planId,
        key: `ms-${planId.slice(-8)}`,
        name: 'MS Pack',
        type: 'credit_pack',
        credits: 100,
        features: {
          models: [],
          maxConcurrentTasks: 1,
          maxSeats: 1,
          storageGb: 1,
          publicApi: false,
          priorityQueue: false,
          watermark: false,
        },
      })
      await tx.insert(planPrice).values({
        id: priceId,
        planId,
        provider: 'stripe',
        providerPriceId: priceId,
        amount: 1000,
        currency: 'USD',
      })
      await tx.insert(purchase).values([
        {
          id: purchaseAlpha,
          workspaceId: wsAlpha,
          userId: userAlpha,
          planId,
          planPriceId: priceId,
          provider: 'stripe',
          providerOrderId: purchaseAlpha,
          status: 'paid',
          amount: 1000,
          currency: 'USD',
          paidAt: at,
          createdAt: at,
        },
        {
          id: purchaseBeta,
          workspaceId: wsBeta,
          userId: userBeta,
          planId,
          planPriceId: priceId,
          provider: 'stripe',
          providerOrderId: purchaseBeta,
          status: 'paid',
          amount: 2000,
          currency: 'USD',
          paidAt: at,
          createdAt: at,
        },
      ])
      await tx.insert(payment).values([
        {
          id: paymentAlpha,
          workspaceId: wsAlpha,
          provider: 'stripe',
          providerPaymentId: paymentAlpha,
          purchaseId: purchaseAlpha,
          kind: 'one_time',
          amount: 1000,
          currency: 'USD',
          paidAt: at,
        },
        {
          id: paymentBeta,
          workspaceId: wsBeta,
          provider: 'stripe',
          providerPaymentId: paymentBeta,
          purchaseId: purchaseBeta,
          kind: 'one_time',
          amount: 2000,
          currency: 'USD',
          paidAt: at,
        },
      ])
      await tx.insert(refundRequest).values({
        id: refundAlpha,
        workspaceId: wsAlpha,
        paymentId: paymentAlpha,
        userId: userAlpha,
        reason: 'test',
        status: 'pending',
      })
      await tx.insert(auditLog).values([
        {
          actorUserId: adminId,
          workspaceId: wsAlpha,
          action: `${fixture}.act`,
          createdAt: at,
          meta: { ok: true },
        },
        {
          actorUserId: adminId,
          workspaceId: wsBeta,
          action: `${fixture}.act`,
          createdAt: at,
          meta: { ok: true },
        },
      ])
    })

    const sql = db.$client
    const [dAll, dAlpha, dBeta] = await Promise.all([
      populationDigests(sql, day, day),
      populationDigests(sql, day, day, { kind: 'site', siteId: 'alpha' }),
      populationDigests(sql, day, day, { kind: 'site', siteId: 'beta' }),
    ])
    await db.insert(metricsDaily).values({
      day,
      registrations: 3,
      totalUsers: 3,
      totalWorkspaces: 2,
      paidWorkspaces: 1,
      mrrByCurrency: { USD: 3000 },
      creditsConsumed: 150,
      overageAbsorbed: 0,
      overageByModel: {},
      textCompleted: 5,
      textFailed: 0,
      textAborted: 0,
      mediaSucceeded: 1,
      mediaFailed: 0,
      revenueOneTime: { USD: 3000 },
      creditsGranted: 200,
      cohortActivated: 2,
      cohortPaid: 2,
      funnelThrough: now,
      metricsVersion: METRICS_VERSION,
      populationDigest: dAll.get(day) ?? '',
      dataThrough: dayThrough,
    })
    await db.insert(metricsDailySite).values([
      {
        day,
        site: 'alpha',
        registrations: 1,
        totalUsers: 1,
        totalWorkspaces: 1,
        paidWorkspaces: 1,
        mrrByCurrency: { USD: 1000 },
        creditsConsumed: 50,
        overageAbsorbed: 0,
        overageByModel: {},
        textCompleted: 2,
        textFailed: 0,
        textAborted: 0,
        mediaSucceeded: 1,
        mediaFailed: 0,
        revenueOneTime: { USD: 1000 },
        creditsGranted: 100,
        cohortActivated: 1,
        cohortPaid: 1,
        funnelThrough: now,
        metricsVersion: METRICS_VERSION,
        populationDigest: dAlpha.get(day) ?? '',
        dataThrough: dayThrough,
      },
      {
        day,
        site: 'beta',
        registrations: 2,
        totalUsers: 2,
        totalWorkspaces: 1,
        paidWorkspaces: 0,
        mrrByCurrency: { USD: 2000 },
        creditsConsumed: 100,
        overageAbsorbed: 0,
        overageByModel: {},
        textCompleted: 3,
        textFailed: 0,
        textAborted: 0,
        mediaSucceeded: 0,
        mediaFailed: 0,
        revenueOneTime: { USD: 2000 },
        creditsGranted: 100,
        cohortActivated: 1,
        cohortPaid: 1,
        funnelThrough: now,
        metricsVersion: METRICS_VERSION,
        populationDigest: dBeta.get(day) ?? '',
        dataThrough: dayThrough,
      },
    ])
    await sql`update metrics_daily m set funnel_digest = m.population_digest || ':' || ${sql.unsafe(funnelCheckText('m'))} where m.day = ${day}`
    await sql`update metrics_daily_site m set funnel_digest = m.population_digest || ':' || ${sql.unsafe(funnelCheckText('m'))} where m.day = ${day}`

    const readToken = await createAdminApiToken(db, adminId, {
      name: `${fixture}-r`,
      scopes: ['admin:read'],
    })
    const writeToken = await createAdminApiToken(db, adminId, {
      name: `${fixture}-w`,
      scopes: ['admin:read', 'admin:write'],
    })
    readClientSingle = await connectAdminMcpTestClient(mcpUrl, readToken.token, (input, init) =>
      respondToAdminMcp(new Request(input, init), () => baseRuntime),
    )
    readClientMulti = await connectAdminMcpTestClient(mcpUrl, readToken.token, (input, init) =>
      respondToAdminMcp(new Request(input, init), () => ({
        ...baseRuntime,
        templateConfig: multiConfig,
      })),
    )
    writeClientMulti = await connectAdminMcpTestClient(mcpUrl, writeToken.token, (input, init) =>
      respondToAdminMcp(new Request(input, init), () => ({
        ...baseRuntime,
        templateConfig: multiConfig,
      })),
    )
  })

  afterAll(async () => {
    await Promise.all([
      readClientSingle?.close(),
      readClientMulti?.close(),
      writeClientMulti?.close(),
    ])
    const migrator = createAdminTestDb('migrator')
    const sql = migrator.$client
    await migrator.delete(auditLog).where(eq(auditLog.actorUserId, adminId))
    await migrator.delete(metricsDaily).where(eq(metricsDaily.day, day))
    await migrator.delete(metricsDailySite).where(eq(metricsDailySite.day, day))
    await migrator.delete(metricsCohortWeekly).where(eq(metricsCohortWeekly.cohortWeek, day))
    await migrator
      .delete(metricsCohortWeeklySite)
      .where(eq(metricsCohortWeeklySite.cohortWeek, day))
    await sql`delete from admin_pending_action where requested_by = ${adminId}`
    await sql`delete from admin_api_token where user_id = ${adminId}`
    await sql`delete from credit_ledger where workspace_id in (${wsAlpha}, ${wsBeta})`
    await sql`delete from credit_grant where workspace_id in (${wsAlpha}, ${wsBeta})`
    await migrator.delete(refundRequest).where(eq(refundRequest.id, refundAlpha))
    await migrator.delete(payment).where(inArray(payment.id, [paymentAlpha, paymentBeta]))
    await migrator.delete(purchase).where(inArray(purchase.id, [purchaseAlpha, purchaseBeta]))
    await migrator.delete(planPrice).where(eq(planPrice.id, priceId))
    await migrator.delete(plan).where(eq(plan.id, planId))
    await migrator.delete(member).where(inArray(member.organizationId, [wsAlpha, wsBeta]))
    await migrator.delete(organization).where(inArray(organization.id, [wsAlpha, wsBeta]))
    await deleteStepUpSessions(migrator)
    await migrator.delete(user).where(inArray(user.id, [adminId, userAlpha, userBeta]))
    await Promise.all([db.close(), migrator.close()])
  })

  it('单站部署：sites.list 返回 multiSite: false，所有带 site 的 MCP 调用一律拒绝', async () => {
    const sitesRes = await readClientSingle.callTool({ name: 'sites.list', arguments: {} })
    expect(sitesRes.isError).toBeFalsy()
    expect(sitesRes.structuredContent).toEqual({ multiSite: false, sites: [] })

    for (const [name, args] of [
      ['metrics.dashboard', { range: 7, site: 'alpha' }],
      ['metrics.summary', { from: day, to: day, site: 'alpha' }],
      ['ops.pending', { site: 'alpha' }],
      ['orders.list', { site: 'alpha' }],
      ['users.search', { site: 'alpha' }],
      ['workspaces.list', { site: 'alpha' }],
      ['audit.list', { site: 'alpha' }],
    ] as const) {
      const res = await readClientSingle.callTool({ name, arguments: args })
      expect(res.isError, name).toBe(true)
      expect(res.structuredContent, name).toMatchObject({
        error: { code: 'INVALID_TOOL_ARGUMENTS' },
      })
    }
  })

  it('多站部署：readAdminDashboardBySite 与单站一致、共享 dataThrough、待处理拆分去重、未归属历史（含存量/留存）检出', async () => {
    const bySite = await readAdminDashboardBySite(db, { range: 7 }, now, multiConfig)
    const alphaSingle = await readAdminDashboard(db, { range: 7, site: 'alpha' }, now, multiConfig)
    const betaSingle = await readAdminDashboard(db, { range: 7, site: 'beta' }, now, multiConfig)

    expect(bySite.siteScopeVersion).toBe(1)
    expect(bySite.multiSite).toBe(true)
    expect(bySite.unassignedHistory).toBe(false)
    expect(bySite.laggingSites).toEqual([])
    expect(bySite.partialCoverage).toBe(false)
    expect(bySite.sites.map((s) => s.id)).toEqual(['alpha', 'beta'])
    expect(bySite.sites[0]?.dashboard).toEqual(alphaSingle)
    expect(bySite.sites[1]?.dashboard).toEqual(betaSingle)
    expect(alphaSingle.site).toBe('alpha')
    expect(betaSingle.site).toBe('beta')
    expect(bySite.dataThrough).toBe(bySite.deploymentDashboard?.dataThrough)
    expect(bySite.sites[0]?.dataThrough).toBe(bySite.deploymentDashboard?.dataThrough)
    expect(bySite.sites[1]?.dataThrough).toBe(bySite.deploymentDashboard?.dataThrough)
    expect(bySite.sites[0]?.dashboard?.dataThrough).toBe(bySite.deploymentDashboard?.dataThrough)
    expect(bySite.sites[1]?.dashboard?.dataThrough).toBe(bySite.deploymentDashboard?.dataThrough)
    // 待处理：confirmations 只出现在 deploymentPending，各站 pending 仅含本站 refunds，unassignedPending 为 0
    expect(bySite.deploymentPending.map((i) => i.id)).toEqual(['confirmations'])
    expect(bySite.sites[0]?.pending.find((i) => i.id === 'refunds')?.count).toBe(1)
    expect(bySite.sites[1]?.pending.find((i) => i.id === 'refunds')?.count).toBe(0)
    expect(bySite.sites[0]?.pending.find((i) => i.id === 'confirmations')).toBeUndefined()
    expect(bySite.unassignedPending.find((i) => i.id === 'refunds')?.count).toBe(0)
    expect(allSitePending(bySite)).toEqual(await readAdminPending(db))

    // 1) 仅存在历史存量（totalUsers > 0，流量全 0）时，unassignedHistory 仍为 true
    await db.insert(metricsDailySite).values({
      day,
      site: UNASSIGNED_SITE,
      registrations: 0,
      totalUsers: 2,
      totalWorkspaces: 0,
      paidWorkspaces: 0,
      mrrByCurrency: {},
      creditsConsumed: 0,
      overageAbsorbed: 0,
      overageByModel: {},
      textCompleted: 0,
      textFailed: 0,
      textAborted: 0,
      metricsVersion: METRICS_VERSION,
      dataThrough: dayThrough,
    })
    try {
      const withStock = await readAdminDashboard(db, { range: 7, site: 'alpha' }, now, multiConfig)
      expect(withStock.unassignedHistory).toBe(true)
      const bySiteWithStock = await readAdminDashboardBySite(db, { range: 7 }, now, multiConfig)
      expect(bySiteWithStock.unassignedHistory).toBe(true)
    } finally {
      await db.$client`delete from metrics_daily_site where day = ${day} and site = ${UNASSIGNED_SITE}`
    }

    // 2) 仅存在未归属周留存同期群行（无日表行）时，unassignedHistory 仍为 true
    // 2006-08-14 对应的最近第 1 周已过完注册周为 2006-07-31
    await db.insert(metricsCohortWeeklySite).values({
      cohortWeek: '2006-07-31',
      weekOffset: 1,
      site: UNASSIGNED_SITE,
      cohortSize: 1,
      retained: 0,
      dataThrough: dayThrough,
    })
    try {
      const withCohort = await readAdminDashboardBySite(db, { range: 7 }, now, multiConfig)
      expect(withCohort.unassignedHistory).toBe(true)
    } finally {
      await db.$client`delete from metrics_cohort_weekly_site where cohort_week = '2006-07-31' and site = ${UNASSIGNED_SITE}`
    }
  })

  it('readAdminDashboardBySite 统一水位：单站滞后、新站空表与汇总半途不混用不同截止日', async () => {
    const prevDay = '2006-08-13'
    const prevThrough = new Date('2006-08-14T00:00:00Z')
    // 场景 A & C（单站滞后 / 汇总半途）：部署与 alpha 有 08-14 与 08-13，beta 仅到 08-13
    const basePrev = {
      day: prevDay,
      registrations: 1,
      totalUsers: 1,
      totalWorkspaces: 1,
      paidWorkspaces: 0,
      mrrByCurrency: {},
      creditsConsumed: 10,
      overageAbsorbed: 0,
      overageByModel: {},
      textCompleted: 0,
      textFailed: 0,
      textAborted: 0,
      metricsVersion: METRICS_VERSION,
      dataThrough: prevThrough,
    }
    await db.insert(metricsDaily).values(basePrev)
    await db.insert(metricsDailySite).values([
      { ...basePrev, site: 'alpha' },
      { ...basePrev, site: 'beta' },
    ])
    const [savedBetaLatest] = await db
      .select()
      .from(metricsDailySite)
      .where(eq(metricsDailySite.site, 'beta'))
    await db.$client`delete from metrics_daily_site where day = ${day} and site = 'beta'`
    try {
      const lagged = await readAdminDashboardBySite(db, { range: 7 }, now, multiConfig)
      expect(lagged.laggingSites).toEqual(['beta'])
      expect(lagged.partialCoverage).toBe(true)
      // 部署、alpha 与 beta 全部统一对齐到共同截止日 2006-08-13
      expect(lagged.dataThrough).toBe(prevThrough.toISOString())
      expect(lagged.deploymentDashboard?.to).toBe(prevDay)
      expect(lagged.deploymentDashboard?.dataThrough).toBe(prevThrough.toISOString())
      for (const s of lagged.sites) {
        expect(s.dataThrough, s.id).toBe(prevThrough.toISOString())
        expect(s.dashboard?.to, s.id).toBe(prevDay)
        expect(s.dashboard?.from, s.id).toBe(lagged.deploymentDashboard?.from)
        expect(s.dashboard?.dataThrough, s.id).toBe(prevThrough.toISOString())
      }
    } finally {
      if (savedBetaLatest && savedBetaLatest.day === day) {
        await db.insert(metricsDailySite).values(savedBetaLatest).onConflictDoNothing()
      } else {
        await db
          .insert(metricsDailySite)
          .values({
            day,
            site: 'beta',
            registrations: 1,
            totalUsers: 1,
            totalWorkspaces: 1,
            paidWorkspaces: 0,
            mrrByCurrency: {},
            creditsConsumed: 0,
            overageAbsorbed: 0,
            overageByModel: {},
            textCompleted: 0,
            textFailed: 0,
            textAborted: 0,
            metricsVersion: METRICS_VERSION,
            dataThrough: dayThrough,
          })
          .onConflictDoNothing()
      }
      await db.$client`delete from metrics_daily where day = ${prevDay}`
      await db.$client`delete from metrics_daily_site where day = ${prevDay}`
    }

    // 场景 B（新站空表）：配置第三站 gamma 尚无任何汇总行
    const threeSiteConfig = defineTemplateConfig({
      app: defaultConfig.app,
      sites: {
        alpha: { hosts: ['alpha.example.test'], name: 'Alpha' },
        beta: { hosts: ['beta.example.test'], name: 'Beta' },
        gamma: { hosts: ['gamma.example.test'], name: 'Gamma' },
      },
    })
    const withEmptySite = await readAdminDashboardBySite(db, { range: 7 }, now, threeSiteConfig)
    expect(withEmptySite.laggingSites).toEqual(['gamma'])
    expect(withEmptySite.partialCoverage).toBe(true)
    expect(withEmptySite.dataThrough).toBe(dayThrough.toISOString())
    expect(withEmptySite.deploymentDashboard?.to).toBe(day)
    expect(withEmptySite.deploymentDashboard?.dataThrough).toBe(dayThrough.toISOString())
    expect(withEmptySite.sites.find((s) => s.id === 'alpha')?.dashboard?.to).toBe(day)
    expect(withEmptySite.sites.find((s) => s.id === 'beta')?.dashboard?.to).toBe(day)
    const gammaEntry = withEmptySite.sites.find((s) => s.id === 'gamma')
    expect(gammaEntry?.id).toBe('gamma')
    expect(gammaEntry?.dataThrough).toBeNull()
    expect(gammaEntry?.dashboard).toBeNull()

    // 场景 D（原报告复现夹具，无共同汇总日）：部署与 Alpha 只有 08-14，Beta 只有 08-13，各行均非零但无交集；
    // 不得混用 Beta 的 08-13 与部署/Alpha 的缺行，也不得把未知总数报成 0：部署与各分站概况载荷整体返回 null，
    // 保留站点 ID、dataThrough: null、laggingSites 与 partialCoverage: true。
    const [savedBetaForDisjoint] = await db
      .select()
      .from(metricsDailySite)
      .where(eq(metricsDailySite.site, 'beta'))
    await db.$client`delete from metrics_daily_site where day = ${day} and site = 'beta'`
    await db.insert(metricsDailySite).values({
      ...basePrev,
      site: 'beta',
      registrations: 2,
      creditsConsumed: 20,
      mrrByCurrency: { USD: 500 },
    })
    try {
      const disjoint = await readAdminDashboardBySite(db, { range: 7 }, now, multiConfig)
      expect(disjoint.partialCoverage).toBe(true)
      expect(disjoint.laggingSites).toEqual(['alpha', 'beta'])
      expect(disjoint.dataThrough).toBeNull()
      expect(disjoint.deploymentDashboard).toBeNull()
      expect(disjoint.sites.map((s) => s.id)).toEqual(['alpha', 'beta'])
      for (const s of disjoint.sites) {
        expect(s.dataThrough, s.id).toBeNull()
        expect(s.dashboard, s.id).toBeNull()
      }
    } finally {
      await db.$client`delete from metrics_daily_site where day = ${prevDay} and site = 'beta'`
      if (savedBetaForDisjoint && savedBetaForDisjoint.day === day) {
        await db.insert(metricsDailySite).values(savedBetaForDisjoint).onConflictDoNothing()
      }
    }

    // 场景 E（漏斗水位不一致）：部署、Alpha、Beta 均有 08-13 行，但部署与 Alpha 的 08-13 行已按更晚的 08-14 漏斗刷新，
    // Beta 仍停在 08-13 漏斗水位；部署与 Alpha 不得沿用更晚漏斗，其漏斗激活/付费与付费转化给 null。
    const [dAllPrev, dAlphaPrev, dBetaPrev] = await Promise.all([
      populationDigests(db.$client, prevDay, prevDay),
      populationDigests(db.$client, prevDay, prevDay, { kind: 'site', siteId: 'alpha' }),
      populationDigests(db.$client, prevDay, prevDay, { kind: 'site', siteId: 'beta' }),
    ])
    const laterFunnel = new Date('2006-08-15T00:00:00Z')
    const earlierFunnel = new Date('2006-08-14T00:00:00Z')
    const [savedBetaForFunnel] = await db
      .select()
      .from(metricsDailySite)
      .where(eq(metricsDailySite.site, 'beta'))
    await db.insert(metricsDaily).values({
      ...basePrev,
      registrations: 2,
      cohortActivated: 2,
      cohortPaid: 1,
      funnelThrough: laterFunnel,
      populationDigest: dAllPrev.get(prevDay) ?? '',
    })
    await db.insert(metricsDailySite).values([
      {
        ...basePrev,
        site: 'alpha',
        registrations: 1,
        cohortActivated: 1,
        cohortPaid: 1,
        funnelThrough: laterFunnel,
        populationDigest: dAlphaPrev.get(prevDay) ?? '',
      },
      {
        ...basePrev,
        site: 'beta',
        registrations: 1,
        cohortActivated: 1,
        cohortPaid: 0,
        funnelThrough: earlierFunnel,
        populationDigest: dBetaPrev.get(prevDay) ?? '',
      },
    ])
    await db.$client`update metrics_daily m set funnel_digest = m.population_digest || ':' || ${db.$client.unsafe(funnelCheckText('m'))} where m.day = ${prevDay}`
    await db.$client`update metrics_daily_site m set funnel_digest = m.population_digest || ':' || ${db.$client.unsafe(funnelCheckText('m'))} where m.day = ${prevDay}`
    await db.$client`delete from metrics_daily_site where day = ${day} and site = 'beta'`
    try {
      const funnelMismatch = await readAdminDashboardBySite(db, { range: 7 }, now, multiConfig)
      expect(funnelMismatch.deploymentDashboard?.to).toBe(prevDay)
      expect(funnelMismatch.deploymentDashboard?.funnel.activated).toBeNull()
      expect(funnelMismatch.deploymentDashboard?.funnel.paid).toBeNull()
      expect(funnelMismatch.deploymentDashboard?.kpis.paidConversion.value).toBeNull()
      const alphaDash = funnelMismatch.sites.find((s) => s.id === 'alpha')?.dashboard
      expect(alphaDash?.funnel.activated).toBeNull()
      expect(alphaDash?.funnel.paid).toBeNull()
      expect(alphaDash?.kpis.paidConversion.value).toBeNull()
      const betaDash = funnelMismatch.sites.find((s) => s.id === 'beta')?.dashboard
      expect(betaDash?.funnel.activated).toBe(1)
      expect(betaDash?.funnel.paid).toBe(0)
      expect(betaDash?.kpis.paidConversion.value).toBe(0)
    } finally {
      await db.$client`delete from metrics_daily where day = ${prevDay}`
      await db.$client`delete from metrics_daily_site where day = ${prevDay}`
      if (savedBetaForFunnel && savedBetaForFunnel.day === day) {
        await db.insert(metricsDailySite).values(savedBetaForFunnel).onConflictDoNothing()
      }
    }
  })

  it('待处理：单站批量不遗漏 refunds、多站未归属退款落入 unassignedPending、缺省无 scope 旧插件不重复计数', async () => {
    // 1) 单站模式：deploymentPending 必须包含 refunds 与 confirmations
    const singleBatch = await readAdminDashboardBySite(db, { range: 7 }, now, defaultConfig)
    expect(singleBatch.multiSite).toBe(false)
    expect(singleBatch.deploymentPending.map((i) => i.id)).toEqual(
      expect.arrayContaining(['refunds', 'confirmations']),
    )
    expect(singleBatch.deploymentPending.find((i) => i.id === 'refunds')?.count).toBe(1)
    expect(singleBatch.unassignedPending).toEqual([])

    // 2) 多站模式：将待审退款空间 site 清空，unassignedPending 捕获该笔退款，不丢失
    await db.update(organization).set({ site: null }).where(eq(organization.id, wsAlpha))
    try {
      const batchUnassigned = await readAdminDashboardBySite(db, { range: 7 }, now, multiConfig)
      expect(batchUnassigned.sites[0]?.pending.find((i) => i.id === 'refunds')?.count).toBe(0)
      expect(batchUnassigned.sites[1]?.pending.find((i) => i.id === 'refunds')?.count).toBe(0)
      expect(batchUnassigned.unassignedPending.find((i) => i.id === 'refunds')?.count).toBe(1)
      expect(allSitePending(batchUnassigned)).toEqual(await readAdminPending(db))
    } finally {
      await db.update(organization).set({ site: 'alpha' }).where(eq(organization.id, wsAlpha))
    }

    // 3) 缺省无 scope 的旧插件默认落入 deploymentPending，不按站点重复计数
    const legacyPlugins: WebPluginRegistration[] = [
      {
        id: 'legacy-test',
        entry: {
          adminPending: [
            {
              id: 'legacy-queue',
              ...pendingLink,
              order: 50,
              count: async () => 7,
            },
          ],
        },
      },
    ]
    const withLegacy = await readAdminDashboardBySite(
      db,
      { range: 7 },
      now,
      multiConfig,
      legacyPlugins,
    )
    expect(withLegacy.deploymentPending.find((i) => i.id === 'legacy-queue')?.count).toBe(7)
    expect(withLegacy.sites[0]?.pending.find((i) => i.id === 'legacy-queue')).toBeUndefined()
    expect(withLegacy.sites[1]?.pending.find((i) => i.id === 'legacy-queue')).toBeUndefined()

    // 4) 保存点兼容 db.$client 原始查询：旧插件通过 db.$client 查常量在普通与批量（单站/多站）都返回 7，
    //    单项在保存点内经 db.$client 抛错返回 null 且不破坏后续插件
    const rawSqlPlugins: WebPluginRegistration[] = [
      {
        id: 'legacy-raw-sql',
        entry: {
          adminPending: [
            {
              id: 'legacy-raw-fail',
              ...pendingLink,
              order: 55,
              count: async (d) => {
                await d.$client`select 1 / 0`
                return 1
              },
            },
            {
              id: 'legacy-raw-seven',
              ...pendingLink,
              order: 56,
              count: async (d) => {
                const [row] = await d.$client<{ n: number }[]>`select 7 as n`
                return Number(row?.n ?? 0)
              },
            },
          ],
        },
      },
    ]
    const plainPending = await readAdminPending(db, rawSqlPlugins)
    expect(plainPending.find((i) => i.id === 'legacy-raw-seven')?.count).toBe(7)
    expect(plainPending.find((i) => i.id === 'legacy-raw-fail')?.count).toBeNull()

    const singleBatchRaw = await readAdminDashboardBySite(
      db,
      { range: 7 },
      now,
      defaultConfig,
      rawSqlPlugins,
    )
    expect(singleBatchRaw.deploymentPending.find((i) => i.id === 'legacy-raw-seven')?.count).toBe(7)
    expect(
      singleBatchRaw.deploymentPending.find((i) => i.id === 'legacy-raw-fail')?.count,
    ).toBeNull()

    const multiBatchRaw = await readAdminDashboardBySite(
      db,
      { range: 7 },
      now,
      multiConfig,
      rawSqlPlugins,
    )
    expect(multiBatchRaw.deploymentPending.find((i) => i.id === 'legacy-raw-seven')?.count).toBe(7)
    expect(
      multiBatchRaw.deploymentPending.find((i) => i.id === 'legacy-raw-fail')?.count,
    ).toBeNull()

    // 5) 类型契约守卫：scope: 'site' 缺少 countUnassigned 时编译报错
    // @ts-expect-error scope: 'site' 的待处理声明必须提供 countUnassigned
    const _missingUnassigned: AdminPendingDecl = {
      id: 'missing-unassigned',
      ...pendingLink,
      order: 60,
      scope: 'site',
      count: async () => 0,
    }
    expect(_missingUnassigned.id).toBe('missing-unassigned')
  })

  it('多站后台列表服务按 site 过滤并在多站模式下附带 site 字段', async () => {
    const usersA = await listAdminUsers(db, { q: fixture, site: 'alpha' }, multiConfig)
    expect(usersA.rows.every((row) => row.site === 'alpha')).toBe(true)
    expect(usersA.rows.map((row) => row.id)).toContain(userAlpha)
    expect(usersA.rows.map((row) => row.id)).not.toContain(userBeta)

    const wsB = await listAdminWorkspaces(db, { q: fixture, site: 'beta' }, multiConfig)
    expect(wsB.rows).toHaveLength(1)
    expect(wsB.rows[0]).toMatchObject({ id: wsBeta, site: 'beta' })

    const ordersA = await listAdminPurchases(
      db,
      { offset: 0, q: fixture, site: 'alpha' },
      multiConfig,
    )
    expect(ordersA.rows).toHaveLength(1)
    expect(ordersA.rows[0]).toMatchObject({ id: purchaseAlpha, site: 'alpha' })

    const auditsB = await listAuditLogs(
      db,
      { offset: 0, action: `${fixture}.act`, site: 'beta' },
      multiConfig,
    )
    expect(auditsB.rows).toHaveLength(1)
    expect(auditsB.rows[0]).toMatchObject({ site: 'beta' })

    // readAdminPending / readAdminPendingScoped 按站点拆分
    const pendingAlpha = await readAdminPending(db, undefined, {
      site: 'alpha',
      config: multiConfig,
    })
    expect(pendingAlpha.find((i) => i.id === 'confirmations')).toBeUndefined()
    expect(pendingAlpha.find((i) => i.id === 'refunds')?.count).toBe(1)

    const scopedBeta = await readAdminPendingScoped(db, { site: 'beta', config: multiConfig })
    expect(scopedBeta.site).toBe('beta')
    expect(scopedBeta.items.find((i) => i.id === 'refunds')?.count).toBe(0)
    expect(scopedBeta.deploymentItems.map((i) => i.id)).toEqual(['confirmations'])
  })

  it('多站 MCP：各工具回显 site、拒绝非法 site，credits.adjust 发起与执行均拦截跨站空间', async () => {
    const sitesRes = await readClientMulti.callTool({ name: 'sites.list', arguments: {} })
    expect(sitesRes.structuredContent).toEqual({
      multiSite: true,
      sites: [
        {
          id: 'alpha',
          name: 'Alpha',
          names: { en: 'Alpha', zh: '站点甲' },
          host: 'alpha.example.com',
          hosts: ['alpha.example.com'],
        },
        {
          id: 'beta',
          name: 'Beta',
          names: { en: 'Beta', zh: '站点乙' },
          host: 'beta.example.com',
          hosts: ['beta.example.com'],
        },
      ],
    })

    const bySite = await readClientMulti.callTool({
      name: 'metrics.dashboard_by_site',
      arguments: { range: 7 },
    })
    expect(bySite.isError).toBeFalsy()
    expect(bySite.structuredContent).toMatchObject({
      siteScopeVersion: 1,
      multiSite: true,
      deploymentPending: [expect.objectContaining({ id: 'confirmations' })],
    })

    // 所有扩展工具传 site 时必须回显 site
    for (const [name, args] of [
      ['metrics.dashboard', { range: 7, site: 'alpha' }],
      ['metrics.summary', { from: day, to: day, site: 'alpha' }],
      ['ops.pending', { site: 'alpha' }],
      ['orders.list', { q: fixture, site: 'alpha' }],
      ['users.search', { q: fixture, site: 'alpha' }],
      ['workspaces.list', { q: fixture, site: 'alpha' }],
      ['audit.list', { action: `${fixture}.act`, site: 'alpha' }],
    ] as const) {
      const res = await readClientMulti.callTool({ name, arguments: args })
      expect(res.isError, name).toBeFalsy()
      expect(res.structuredContent, name).toMatchObject({ site: 'alpha' })
    }

    // ops.pending 传 site 时拆出 deploymentItems；不传保持 { items }
    const pendingScoped = await readClientMulti.callTool({
      name: 'ops.pending',
      arguments: { site: 'alpha' },
    })
    expect(pendingScoped.structuredContent).toMatchObject({
      site: 'alpha',
      deploymentItems: [expect.objectContaining({ id: 'confirmations' })],
    })
    expect(
      (pendingScoped.structuredContent as { items: { id: string }[] }).items.find(
        (i) => i.id === 'confirmations',
      ),
    ).toBeUndefined()

    const pendingAll = await readClientMulti.callTool({ name: 'ops.pending', arguments: {} })
    expect(pendingAll.structuredContent).not.toHaveProperty('site')
    expect(pendingAll.structuredContent).not.toHaveProperty('deploymentItems')

    // 非法站点（含保留字）一律拒绝
    for (const badSite of ['gamma', 'all', UNASSIGNED_SITE]) {
      const res = await readClientMulti.callTool({
        name: 'metrics.dashboard',
        arguments: { range: 7, site: badSite },
      })
      expect(res.isError, badSite).toBe(true)
      expect(res.structuredContent, badSite).toMatchObject({
        error: { code: 'INVALID_TOOL_ARGUMENTS' },
      })
    }

    // credits.adjust：跨站空间被 404 WORKSPACE_NOT_FOUND 拒绝
    const crossSite = await writeClientMulti.callTool({
      name: 'credits.adjust',
      arguments: {
        workspace: wsBeta,
        kind: 'grant',
        amount: 10,
        reason: 'cross site probe',
        site: 'alpha',
        dryRun: true,
      },
    })
    expect(crossSite.isError).toBe(true)
    expect(crossSite.structuredContent).toMatchObject({
      error: { code: 'WORKSPACE_NOT_FOUND' },
    })

    // credits.adjust：同站 dryRun 与正式发起均回显 site
    const sameDry = await writeClientMulti.callTool({
      name: 'credits.adjust',
      arguments: {
        workspace: wsAlpha,
        kind: 'grant',
        amount: 10,
        reason: 'same site preview',
        site: 'alpha',
        dryRun: true,
      },
    })
    expect(sameDry.isError).toBeFalsy()
    expect(sameDry.structuredContent).toMatchObject({ dryRun: true, site: 'alpha' })

    const requested = await writeClientMulti.callTool({
      name: 'credits.adjust',
      arguments: {
        workspace: wsAlpha,
        kind: 'grant',
        amount: 10,
        reason: 'same site confirm',
        site: 'alpha',
      },
    })
    expect(requested.isError).toBeFalsy()
    expect(requested.structuredContent).toMatchObject({
      status: 'needs_owner_confirm',
      site: 'alpha',
    })
    const confirmationId = (requested.structuredContent as { confirmationId: string })
      .confirmationId

    // 确认执行前空间 site 变为其他站时，execute 复检拦截并失败为 WORKSPACE_NOT_FOUND
    const verifiedSession = await stepUpSession(db, adminId)
    await db.update(organization).set({ site: 'beta' }).where(eq(organization.id, wsAlpha))
    try {
      const outcome = await confirmPendingAction(
        {
          db,
          admin: { id: adminId },
          session: verifiedSession,
          cache: adminCache,
          ip: null,
        },
        confirmationId,
        () =>
          creditsAdjust.execute?.({
            cache: adminCache,
            workersAiAvailable: false,
            aiFaultInjectionEnabled: false,
          }),
      )
      expect(outcome).toMatchObject({
        status: 'failed',
        result: { code: 'WORKSPACE_NOT_FOUND' },
      })
    } finally {
      await db.update(organization).set({ site: 'alpha' }).where(eq(organization.id, wsAlpha))
    }

    // 并发竞态回归：确认事务等待 adjustmentId 咨询锁期间，另一连接把空间从 alpha 换站到 beta 并提交；
    // 放锁后 adjustAdminCredits 在积分空间锁 + organization FOR SHARE 行锁内复检失败，返回 WORKSPACE_NOT_FOUND 且不写入任何积分。
    const raceRequested = await writeClientMulti.callTool({
      name: 'credits.adjust',
      arguments: {
        workspace: wsAlpha,
        kind: 'grant',
        amount: 25,
        reason: 'concurrent site move race',
        site: 'alpha',
      },
    })
    expect(raceRequested.isError).toBeFalsy()
    const raceConfirmId = (raceRequested.structuredContent as { confirmationId: string })
      .confirmationId
    const [pendingRow] = await db.$client<{ payload: { adjustment: { adjustmentId: string } } }[]>`
      select payload from admin_pending_action where id = ${raceConfirmId}`
    const raceAdjustmentId = pendingRow?.payload.adjustment.adjustmentId ?? ''
    expect(raceAdjustmentId).toBeTruthy()

    const lockDb = createAdminTestDb('app')
    let releaseLock!: () => void
    const lockReleased = new Promise<void>((resolve) => {
      releaseLock = resolve
    })
    let lockAcquired!: () => void
    const acquired = new Promise<void>((resolve) => {
      lockAcquired = resolve
    })
    const holder = lockDb.$client.begin(async (txSql) => {
      await txSql`select pg_advisory_xact_lock(hashtextextended(${`admin-credit:${raceAdjustmentId}`}, 0))`
      lockAcquired()
      await lockReleased
      await txSql`update organization set site = 'beta' where id = ${wsAlpha}`
    })
    try {
      await acquired
      const confirmPromise = confirmPendingAction(
        {
          db,
          admin: { id: adminId },
          session: verifiedSession,
          cache: adminCache,
          ip: null,
        },
        raceConfirmId,
        () =>
          creditsAdjust.execute?.({
            cache: adminCache,
            workersAiAvailable: false,
            aiFaultInjectionEnabled: false,
          }),
      )
      await new Promise((resolve) => setTimeout(resolve, 60))
      releaseLock()
      await holder
      const raceOutcome = await confirmPromise
      expect(raceOutcome).toMatchObject({
        status: 'failed',
        result: { code: 'WORKSPACE_NOT_FOUND' },
      })
      const grants = await db.$client`
        select id from credit_grant where workspace_id = ${wsAlpha} and source_ref = ${raceAdjustmentId}`
      expect(grants).toHaveLength(0)
    } finally {
      releaseLock()
      await holder.catch(() => {})
      await db.update(organization).set({ site: 'alpha' }).where(eq(organization.id, wsAlpha))
      // Node 下借用同一连接池，不能直接结束后续用例还要使用的底层连接。
      await lockDb.close()
    }
  })

  it('积分调整与正常发放/撤销并发：复用空间积分锁顺序，均成功且不发生 40P01 死锁', async () => {
    // 场景 1：正常 grant() 事务先持空间积分锁，再并行发起管理员积分发放调整，确认两笔都成功且无死锁
    const connA = createAdminTestDb('app')
    const connB = createAdminTestDb('app')
    let releaseNormal!: () => void
    const normalReleased = new Promise<void>((resolve) => {
      releaseNormal = resolve
    })
    let normalLocked!: () => void
    const normalAcquired = new Promise<void>((resolve) => {
      normalLocked = resolve
    })
    const normalSourceRef = `normal-grant-${newId()}`
    const adminAdjustmentId = newId()
    const verifiedSession = await stepUpSession(db, adminId)
    try {
      const normalTx = connA.transaction(async (tx) => {
        await lockWorkspaceCredits(tx, wsAlpha)
        normalLocked()
        await normalReleased
        return grant(tx, {
          workspaceId: wsAlpha,
          source: 'signup',
          sourceRef: normalSourceRef,
          amount: 15,
        })
      })
      await normalAcquired
      const adminTx = runAdminAction(
        { db: connB, admin: { id: adminId }, session: verifiedSession, ip: null },
        'credits.adjust',
        (scope) =>
          adjustAdminCredits(
            scope,
            {
              kind: 'grant',
              adjustmentId: adminAdjustmentId,
              workspaceId: wsAlpha,
              amount: 20,
              expiresAt: null,
              reason: 'concurrent with normal grant',
            },
            { expectedSite: 'alpha' },
          ),
      )
      // 给管理员调整事务充分时间进入锁等待，再放行正常发放事务
      await new Promise((resolve) => setTimeout(resolve, 100))
      releaseNormal()
      const [normalResult, adminResult] = await Promise.all([normalTx, adminTx])
      expect(normalResult.amount).toBe(15)
      expect(adminResult).toEqual({ replayed: false })

      // 场景 2：管理员撤销（含 beforeApply 锁批次）与正常发放并行，两笔都成功且无死锁
      const targetGrant = await grant(connA, {
        workspaceId: wsAlpha,
        source: 'admin',
        sourceRef: `revoke-target-${newId()}`,
        amount: 30,
      })
      const revokeReq = await writeClientMulti.callTool({
        name: 'credits.adjust',
        arguments: {
          workspace: wsAlpha,
          kind: 'revoke',
          grantId: targetGrant.id,
          reason: 'concurrent revoke with normal grant',
          site: 'alpha',
        },
      })
      expect(revokeReq.isError).toBeFalsy()
      const revokeConfirmId = (revokeReq.structuredContent as { confirmationId: string })
        .confirmationId

      let releaseNormal2!: () => void
      const normal2Released = new Promise<void>((resolve) => {
        releaseNormal2 = resolve
      })
      let normal2Locked!: () => void
      const normal2Acquired = new Promise<void>((resolve) => {
        normal2Locked = resolve
      })
      const normal2Tx = connA.transaction(async (tx) => {
        await lockWorkspaceCredits(tx, wsAlpha)
        normal2Locked()
        await normal2Released
        return grant(tx, {
          workspaceId: wsAlpha,
          source: 'signup',
          sourceRef: `normal-grant-2-${newId()}`,
          amount: 12,
        })
      })
      await normal2Acquired
      const revokeConfirmTx = confirmPendingAction(
        {
          db: connB,
          admin: { id: adminId },
          session: verifiedSession,
          cache: adminCache,
          ip: null,
        },
        revokeConfirmId,
        () =>
          creditsAdjust.execute?.({
            cache: adminCache,
            workersAiAvailable: false,
            aiFaultInjectionEnabled: false,
          }),
      )
      await new Promise((resolve) => setTimeout(resolve, 100))
      releaseNormal2()
      const [normal2Result, revokeOutcome] = await Promise.all([normal2Tx, revokeConfirmTx])
      expect(normal2Result.amount).toBe(12)
      expect(revokeOutcome).toMatchObject({ status: 'done' })
    } finally {
      releaseNormal()
      await Promise.all([connA.close(), connB.close()])
    }
  })
})

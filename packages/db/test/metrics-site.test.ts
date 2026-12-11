import { env } from 'cloudflare:workers'
import { newId } from '@saas/shared'
import { and, eq, inArray } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  countPayingUsers,
  countPayingUsersByBucket,
  createDb,
  METRICS_VERSION,
  metricsCohortWeeklySite,
  metricsDailySite,
  organization,
  payment,
  plan,
  planPrice,
  populationDigests,
  purchase,
  type SiteMetricScope,
  user,
} from '../src/index.ts'

const db = createDb(env.HYPERDRIVE)
const day = '2004-03-10'
const at = '2004-03-10T10:00:00Z'
const start = new Date('2004-03-10T00:00:00Z')
const end = new Date('2004-03-11T00:00:00Z')

const uAlpha = newId()
const uAlphaTest = newId()
const uBeta = newId()
const uLegacy = newId()
const users = [uAlpha, uAlphaTest, uBeta, uLegacy]

const wsAlpha = uAlpha
const wsAlphaTest = uAlphaTest
const wsBeta = uBeta
const wsLegacy = uLegacy
const spaces = [wsAlpha, wsAlphaTest, wsBeta, wsLegacy]

const planId = newId()
const priceId = newId()
const puAlpha = newId()
const puAlphaTest = newId()
const puBeta = newId()
const puLegacy = newId()

beforeAll(async () => {
  const sql = db.$client
  await db.insert(user).values([
    { id: uAlpha, name: 'A', email: `${uAlpha}@a.invalid`, site: 'alpha', createdAt: new Date(at) },
    {
      id: uAlphaTest,
      name: 'AT',
      email: `${uAlphaTest}@a.invalid`,
      site: 'alpha',
      testAccount: true,
      createdAt: new Date(at),
    },
    { id: uBeta, name: 'B', email: `${uBeta}@b.invalid`, site: 'beta', createdAt: new Date(at) },
    { id: uLegacy, name: 'L', email: `${uLegacy}@l.invalid`, site: null, createdAt: new Date(at) },
  ])
  await db.insert(organization).values([
    { id: wsAlpha, name: 'A', slug: `ms-db-${wsAlpha.slice(-8)}`, isPersonal: true, site: 'alpha' },
    {
      id: wsAlphaTest,
      name: 'AT',
      slug: `ms-db-${wsAlphaTest.slice(-8)}`,
      isPersonal: true,
      site: 'alpha',
    },
    { id: wsBeta, name: 'B', slug: `ms-db-${wsBeta.slice(-8)}`, isPersonal: true, site: 'beta' },
    { id: wsLegacy, name: 'L', slug: `ms-db-${wsLegacy.slice(-8)}`, isPersonal: true, site: null },
  ])
  await db.insert(plan).values({
    id: planId,
    key: `ms-db-${planId.slice(-8)}`,
    name: 'Pack',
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
  await db.insert(planPrice).values({
    id: priceId,
    planId,
    provider: 'stripe',
    providerPriceId: priceId,
    amount: 1000,
    currency: 'USD',
  })
  await db.insert(purchase).values([
    {
      id: puAlpha,
      workspaceId: wsAlpha,
      userId: uAlpha,
      planId,
      planPriceId: priceId,
      provider: 'stripe',
      providerOrderId: puAlpha,
      status: 'paid',
      amount: 1000,
      currency: 'USD',
    },
    {
      id: puAlphaTest,
      workspaceId: wsAlphaTest,
      userId: uAlphaTest,
      planId,
      planPriceId: priceId,
      provider: 'stripe',
      providerOrderId: puAlphaTest,
      status: 'paid',
      amount: 1000,
      currency: 'USD',
    },
    {
      id: puBeta,
      workspaceId: wsBeta,
      userId: uBeta,
      planId,
      planPriceId: priceId,
      provider: 'stripe',
      providerOrderId: puBeta,
      status: 'paid',
      amount: 1000,
      currency: 'USD',
    },
    {
      id: puLegacy,
      workspaceId: wsLegacy,
      userId: uLegacy,
      planId,
      planPriceId: priceId,
      provider: 'stripe',
      providerOrderId: puLegacy,
      status: 'paid',
      amount: 1000,
      currency: 'USD',
    },
  ])
  await sql`insert into payment (id, workspace_id, provider, provider_payment_id, purchase_id, kind, amount, currency, paid_at) values
    (${newId()}, ${wsAlpha}, 'stripe', ${newId()}, ${puAlpha}, 'one_time', 1000, 'USD', ${at}),
    (${newId()}, ${wsAlphaTest}, 'stripe', ${newId()}, ${puAlphaTest}, 'one_time', 1000, 'USD', ${at}),
    (${newId()}, ${wsBeta}, 'stripe', ${newId()}, ${puBeta}, 'one_time', 1000, 'USD', ${at}),
    (${newId()}, ${wsLegacy}, 'stripe', ${newId()}, ${puLegacy}, 'one_time', 1000, 'USD', ${at})`
})

afterAll(async () => {
  const migrator = createDb(env.HYPERDRIVE_MIGRATOR)
  await migrator.delete(metricsDailySite).where(eq(metricsDailySite.day, day))
  await migrator
    .delete(metricsCohortWeeklySite)
    .where(eq(metricsCohortWeeklySite.cohortWeek, '2004-03-08'))
  await migrator.delete(payment).where(inArray(payment.workspaceId, spaces))
  await migrator
    .delete(purchase)
    .where(inArray(purchase.id, [puAlpha, puAlphaTest, puBeta, puLegacy]))
  await migrator.delete(planPrice).where(eq(planPrice.id, priceId))
  await migrator.delete(plan).where(eq(plan.id, planId))
  await migrator.delete(organization).where(inArray(organization.id, spaces))
  await migrator.delete(user).where(inArray(user.id, users))
})

describe('分站汇总表与分站统计过滤（packages/db）', () => {
  it('metricsDailySite 与 metricsCohortWeeklySite 复合主键可按站点独立读写', async () => {
    await db.insert(metricsDailySite).values([
      {
        day,
        site: 'alpha',
        registrations: 2,
        totalUsers: 2,
        totalWorkspaces: 2,
        paidWorkspaces: 1,
        mrrByCurrency: { USD: 1000 },
        creditsConsumed: 50,
        overageAbsorbed: 0,
        overageByModel: {},
        textCompleted: 1,
        textFailed: 0,
        textAborted: 0,
        metricsVersion: METRICS_VERSION,
        dataThrough: end,
      },
      {
        day,
        site: 'beta',
        registrations: 3,
        totalUsers: 3,
        totalWorkspaces: 3,
        paidWorkspaces: 0,
        mrrByCurrency: {},
        creditsConsumed: 20,
        overageAbsorbed: 0,
        overageByModel: {},
        textCompleted: 0,
        textFailed: 0,
        textAborted: 0,
        metricsVersion: METRICS_VERSION,
        dataThrough: end,
      },
    ])
    await db.insert(metricsCohortWeeklySite).values([
      {
        cohortWeek: '2004-03-08',
        weekOffset: 1,
        site: 'alpha',
        cohortSize: 2,
        retained: 1,
        dataThrough: end,
      },
      {
        cohortWeek: '2004-03-08',
        weekOffset: 1,
        site: 'beta',
        cohortSize: 3,
        retained: 2,
        dataThrough: end,
      },
    ])
    const [alphaRow] = await db
      .select()
      .from(metricsDailySite)
      .where(and(eq(metricsDailySite.day, day), eq(metricsDailySite.site, 'alpha')))
    expect(alphaRow?.registrations).toBe(2)
    const cohorts = await db
      .select()
      .from(metricsCohortWeeklySite)
      .where(eq(metricsCohortWeeklySite.cohortWeek, '2004-03-08'))
    expect(cohorts).toHaveLength(2)
  })

  it('populationDigests 与 countPayingUsers* 按 siteFilter 隔离且合计等于全量', async () => {
    const sql = db.$client
    const alphaScope: SiteMetricScope = { kind: 'site', siteId: 'alpha' }
    const betaScope: SiteMetricScope = { kind: 'site', siteId: 'beta' }
    const unassignedScope: SiteMetricScope = { kind: 'unassigned', knownSites: ['alpha', 'beta'] }

    const [totalPayers, alphaPayers, betaPayers, unassignedPayers] = await Promise.all([
      countPayingUsers(sql, start, end),
      countPayingUsers(sql, start, end, alphaScope),
      countPayingUsers(sql, start, end, betaScope),
      countPayingUsers(sql, start, end, unassignedScope),
    ])
    expect(alphaPayers).toBe(1)
    expect(betaPayers).toBe(1)
    expect(unassignedPayers).toBe(1)
    expect(alphaPayers + betaPayers + unassignedPayers).toBe(totalPayers)

    const alphaBucket = await countPayingUsersByBucket(sql, start, end, 'day', alphaScope)
    expect(alphaBucket.get(day)).toBe(1)

    // 标 alpha 测试账号不会影响 beta 摘要
    const alphaDigest = (await populationDigests(sql, day, day, alphaScope)).get(day)
    const betaDigest = (await populationDigests(sql, day, day, betaScope)).get(day)
    expect(alphaDigest).not.toBe(betaDigest)
    // beta 没有测试账号，其摘要为空串的 md5
    const emptyDigest = (await populationDigests(sql, '1999-01-01', '1999-01-01', betaScope)).get(
      '1999-01-01',
    )
    expect(betaDigest).toBe(emptyDigest)
  })
})

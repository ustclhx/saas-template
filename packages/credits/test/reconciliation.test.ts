import {
  creditDebt,
  creditGrant,
  creditHold,
  creditHoldAllocation,
  creditLedger,
  member,
  organization,
  payment,
  plan,
  planPrice,
  subscription,
  user,
} from '@saas/db'
import * as schema from '@saas/db/schema'
import { newId } from '@saas/shared'
import { eq, inArray } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'
import { capture, grant, hold, release } from '../src/index.ts'
import { expireWorkspaceCredits, reducePaymentCredits, revokeGrant } from '../src/lifecycle.ts'
import { findCreditDifferences, reconcileWorkspaceCredits } from '../src/queries.ts'

const url = process.env.CREDITS_TEST_DATABASE_URL
if (!url) throw new Error('Missing isolated test database')
const client = postgres(url, { max: 12 })
const db = drizzle(client, { schema })
const DAY = 86_400_000
let userId: string
let workspaces: string[]

const workspace = async (options: { deletedAt?: Date } = {}) => {
  const id = newId()
  await db.insert(organization).values({ id, name: 'Reconcile', slug: id, ...options })
  await db.insert(member).values({ id: newId(), organizationId: id, userId, role: 'owner' })
  workspaces.push(id)
  return id
}
const give = (workspaceId: string, amount: number, extra: Partial<{ paymentId: string }> = {}) =>
  grant(db, { workspaceId, source: 'admin', sourceRef: newId(), amount, ...extra })
const reserve = (workspaceId: string, amount: number) =>
  hold(db, { workspaceId, userId, amount, refType: 'ai_message', refId: newId() })
const elapse = (grantId: string) =>
  db
    .update(creditGrant)
    .set({ expiresAt: new Date(Date.now() - DAY) })
    .where(eq(creditGrant.id, grantId))

beforeEach(async () => {
  userId = newId()
  workspaces = []
  await db
    .insert(user)
    .values({ id: userId, name: 'Reconciliation fixture', email: `${userId}@example.test` })
})
afterEach(async () => {
  const holds = db
    .select({ id: creditHold.id })
    .from(creditHold)
    .where(inArray(creditHold.workspaceId, workspaces))
  await db.delete(creditHoldAllocation).where(inArray(creditHoldAllocation.holdId, holds))
  for (const table of [creditLedger, creditHold, creditGrant, creditDebt, payment, subscription])
    await db.delete(table).where(inArray(table.workspaceId, workspaces))
  await db.delete(planPrice).where(inArray(planPrice.planId, workspaces))
  await db.delete(plan).where(inArray(plan.id, workspaces))
  await db.delete(member).where(inArray(member.organizationId, workspaces))
  await db.delete(organization).where(inArray(organization.id, workspaces))
  await db.delete(user).where(eq(user.id, userId))
})
afterAll(() => client.end())

/** 逐个空间查（旧算法）得到的差异，与汇总查询逐项比对 */
async function oneByOne() {
  const rows = []
  for (const workspaceId of [...workspaces].sort()) {
    const { ledgerTotal, activeRemaining, held, debt, difference } =
      await reconcileWorkspaceCredits(db, workspaceId)
    if (difference !== 0)
      rows.push({ workspaceId, ledgerTotal, activeRemaining, held, debt, difference })
  }
  return rows
}
const stored = () =>
  Promise.all(
    [creditLedger, creditGrant, creditHold, creditDebt].map((table) =>
      db.select().from(table).where(inArray(table.workspaceId, workspaces)),
    ),
  )
const payFor = async (workspaceId: string) => {
  const ids = { price: newId(), subscription: newId(), payment: newId() }
  const period = { start: new Date(Date.now() - DAY), end: new Date(Date.now() + 29 * DAY) }
  await db.insert(plan).values({
    id: workspaceId,
    key: workspaceId,
    name: 'Reconcile',
    type: 'subscription',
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
    id: ids.price,
    planId: workspaceId,
    provider: 'stripe',
    providerPriceId: ids.price,
    interval: 'month',
    amount: 1000,
    currency: 'usd',
  })
  await db.insert(subscription).values({
    id: ids.subscription,
    workspaceId,
    planId: workspaceId,
    planPriceId: ids.price,
    provider: 'stripe',
    providerSubscriptionId: ids.subscription,
    status: 'active',
    currentPeriodStart: period.start,
    currentPeriodEnd: period.end,
    lastEventAt: period.start,
  })
  await db.insert(payment).values({
    id: ids.payment,
    workspaceId,
    provider: 'stripe',
    providerPaymentId: ids.payment,
    subscriptionId: ids.subscription,
    planPriceId: ids.price,
    kind: 'initial',
    periodStart: period.start,
    periodEnd: period.end,
    amount: 1000,
    currency: 'usd',
    paidAt: period.start,
  })
  return ids.payment
}

describe('findCreditDifferences', () => {
  it('matches the per-workspace algorithm for every kind of balance', async () => {
    await workspace() // 空空间
    const plain = await workspace()
    await give(plain, 100)
    const reserved = await workspace()
    await give(reserved, 100)
    await reserve(reserved, 30)
    const settled = await workspace()
    await give(settled, 100)
    const captured = await reserve(settled, 40)
    await capture(db, { workspaceId: settled, holdId: captured.id, actualAmount: 25 })
    const returned = await reserve(settled, 10)
    await release(db, { workspaceId: settled, holdId: returned.id })
    const pendingExpiry = await workspace()
    await elapse((await give(pendingExpiry, 70)).id)
    const expired = await workspace()
    await elapse((await give(expired, 70)).id)
    await expireWorkspaceCredits(db, expired)
    const refunded = await workspace()
    const paymentId = await payFor(refunded)
    await give(refunded, 100, { paymentId })
    await reserve(refunded, 20)
    await reducePaymentCredits(db, {
      workspaceId: refunded,
      paymentId,
      share: { kept: 600, total: 1000 },
    })
    const revoked = await workspace()
    const revokedGrant = await give(revoked, 50)
    const outstanding = await reserve(revoked, 15)
    await revokeGrant(db, { workspaceId: revoked, grantId: revokedGrant.id })
    const indebted = await workspace()
    await give(indebted, 10)
    const overrun = await reserve(indebted, 10)
    await capture(db, {
      workspaceId: indebted,
      holdId: overrun.id,
      actualAmount: 60,
      overage: { maxCredits: 0 },
    })
    const deleted = await workspace({ deletedAt: new Date() })
    await give(deleted, 33)

    expect(await oneByOne()).toEqual([])
    expect(await findCreditDifferences(db, { workspaceIds: workspaces })).toEqual({
      total: workspaces.length,
      differences: [],
    })

    // 四张表各造一处差异，正负都有；软删空间与空空间也不漏
    const nudge = (workspaceId: string, delta: number) =>
      db.insert(creditLedger).values({ workspaceId, type: 'adjust', delta })
    await nudge(plain, 7)
    await nudge(workspaces[0] as string, -5)
    await nudge(deleted, -33)
    await nudge(pendingExpiry, -70)
    await db.update(creditGrant).set({ remaining: 1 }).where(eq(creditGrant.workspaceId, refunded))
    await db.update(creditHold).set({ amount: 99 }).where(eq(creditHold.id, outstanding.id))
    await db.update(creditDebt).set({ amount: 1 }).where(eq(creditDebt.workspaceId, indebted))

    const expected = await oneByOne()
    const before = await stored()
    const found = await findCreditDifferences(db, { workspaceIds: workspaces })
    expect(found).toEqual({ total: workspaces.length, differences: expected })
    expect(new Set(found.differences.map((row) => row.workspaceId))).toEqual(
      new Set([plain, workspaces[0], deleted, pendingExpiry, refunded, revoked, indebted]),
    )
    expect(found.differences.some((row) => row.difference > 0)).toBe(true)
    expect(found.differences.some((row) => row.difference < 0)).toBe(true)
    expect(await stored()).toEqual(before)
  })

  it('keeps 64-bit totals exact', async () => {
    const id = await workspace()
    await db.insert(creditLedger).values(
      Array.from({ length: 3 }, () => ({
        workspaceId: id,
        type: 'adjust' as const,
        delta: 2_147_483_647,
      })),
    )
    const { differences } = await findCreditDifferences(db, { workspaceIds: workspaces })
    expect(differences.map((row) => row.difference)).toEqual([6_442_450_941])
    expect(differences).toEqual(await oneByOne())
  })

  it('never reports a difference while credits are being written', async () => {
    const ids = [await workspace(), await workspace(), await workspace()]
    for (const id of ids) await give(id, 1000)
    let writing = true
    let writes = 0
    const writers = ids.map(async (id) => {
      while (writing) {
        const added = await give(id, 20)
        const first = await reserve(id, 10)
        await capture(db, { workspaceId: id, holdId: first.id, actualAmount: 6 })
        const second = await reserve(id, 5)
        await release(db, { workspaceId: id, holdId: second.id })
        await elapse(added.id)
        await expireWorkspaceCredits(db, id)
        writes++
      }
    })
    try {
      for (let round = 0; round < 20 || writes < ids.length * 2; round++)
        expect((await findCreditDifferences(db, { workspaceIds: ids })).differences).toEqual([])
    } finally {
      writing = false
      await Promise.all(writers)
    }
    expect((await findCreditDifferences(db, { workspaceIds: ids })).differences).toEqual([])
  })
})

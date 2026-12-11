import { getCreditBalance, grant, hold, release } from '@saas/credits'
import {
  auditLog,
  billingCustomer,
  createDb,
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
  refundRequest,
  subscription,
  user,
} from '@saas/db'
import { and, eq, inArray } from 'drizzle-orm'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  clearResolvedRefundContacts,
  type HoldSweepHandler,
  registerHoldSweeper,
  runAnnualGrants,
  runCreditExpiration,
  runCreditReconciliation,
  runHoldSweep,
} from './cron.ts'
import { subscriptionMonthAnchor } from './events.ts'
import type { PaymentProvider, SubscriptionSnapshot } from './provider.ts'
import { runSubscriptionReconciliation } from './subscription-reconciliation.ts'

const testEnv = (globalThis as unknown as { process: { env: Record<string, string | undefined> } })
  .process.env
const url = testEnv.BILLING_TEST_DATABASE_URL
if (!url) throw new Error('Missing isolated billing test database')
const db = createDb({ connectionString: url })
// audit_log 对 app 只追加（@saas/db 迁移 0009），审计行由 migrator 清理
const migrator = createDb({ connectionString: testEnv.MIGRATION_DATABASE_URL ?? '' })
const id = () => crypto.randomUUID()
let ws: string, uid: string, pid: string, price: string, sid: string, paid: string
let now: Date, start: Date, end: Date
const disposers: (() => void)[] = []
beforeEach(async () => {
  ws = id()
  uid = id()
  pid = id()
  price = id()
  sid = id()
  paid = id()
  now = new Date()
  // The previous month is elapsed in both injected and PostgreSQL clocks.
  start = subscriptionMonthAnchor(now, -2)
  end = subscriptionMonthAnchor(start, 12)
  await db.insert(user).values({ id: uid, name: 'Cron', email: `${uid}@example.test` })
  await db.insert(organization).values({ id: ws, name: 'Cron', slug: ws })
  await db.insert(member).values({ id: id(), userId: uid, organizationId: ws, role: 'owner' })
  await db.insert(plan).values({
    id: pid,
    key: pid,
    name: 'Cron',
    type: 'subscription',
    credits: 10,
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
    id: price,
    planId: pid,
    provider: 'stripe',
    providerPriceId: price,
    interval: 'year',
    amount: 1000,
    currency: 'USD',
  })
  await db.insert(subscription).values({
    id: sid,
    workspaceId: ws,
    planId: pid,
    planPriceId: price,
    provider: 'stripe',
    providerSubscriptionId: sid,
    status: 'active',
    currentPeriodStart: start,
    currentPeriodEnd: end,
    lastEventAt: start,
  })
  await db.insert(payment).values({
    id: paid,
    workspaceId: ws,
    subscriptionId: sid,
    planPriceId: price,
    provider: 'stripe',
    providerPaymentId: paid,
    kind: 'initial',
    status: 'succeeded',
    amount: 1000,
    currency: 'USD',
    periodStart: start,
    periodEnd: end,
    paidAt: start,
  })
})
/** 删除一个测试空间及其计费、积分数据 */
const purgeWorkspace = async (workspaceId: string) => {
  const holds = await db.select().from(creditHold).where(eq(creditHold.workspaceId, workspaceId))
  if (holds.length)
    await db.delete(creditHoldAllocation).where(
      inArray(
        creditHoldAllocation.holdId,
        holds.map((h) => h.id),
      ),
    )
  for (const table of [
    creditLedger,
    creditHold,
    creditGrant,
    creditDebt,
    refundRequest,
    payment,
    subscription,
    billingCustomer,
  ])
    await db.delete(table).where(eq(table.workspaceId, workspaceId))
  await migrator.delete(auditLog).where(eq(auditLog.workspaceId, workspaceId))
  await db.delete(member).where(eq(member.organizationId, workspaceId))
  await db.delete(organization).where(eq(organization.id, workspaceId))
}
/** 本用例造的范围外空间（验证 workspaceIds 只会少选），在 afterEach 中先于 ws 删除 */
const others: string[] = []
const otherWorkspace = async () => {
  const other = id()
  others.push(other)
  await db.insert(organization).values({ id: other, name: 'Cron other', slug: other })
  await db.insert(member).values({ id: id(), userId: uid, organizationId: other, role: 'owner' })
  return other
}
afterEach(async () => {
  for (const dispose of disposers.splice(0)) dispose()
  for (const other of others.splice(0)) await purgeWorkspace(other)
  await purgeWorkspace(ws)
  await db.delete(user).where(eq(user.id, uid))
  await db.delete(planPrice).where(eq(planPrice.planId, pid))
  await db.delete(plan).where(eq(plan.id, pid))
})
afterAll(() => Promise.all([db.$client.end(), migrator.$client.end()]))
const grants = () => db.select().from(creditGrant).where(eq(creditGrant.workspaceId, ws))
const ledger = () => db.select().from(creditLedger).where(eq(creditLedger.workspaceId, ws))
const scopedFailures = (result: { failures: { workspaceId: string }[] }) =>
  result.failures.filter((f) => f.workspaceId === ws)

describe('billing cron on isolated PostgreSQL', () => {
  it('uses historical annual price and retained cancellation; expires late months and repeats without extra ledger', async () => {
    const changed = id()
    await db.insert(planPrice).values({
      id: changed,
      planId: pid,
      provider: 'stripe',
      providerPriceId: changed,
      interval: 'month',
      amount: 2000,
      currency: 'USD',
    })
    await db.update(planPrice).set({ active: false }).where(eq(planPrice.id, price))
    await db
      .update(subscription)
      .set({ planPriceId: changed, status: 'canceled', cancelAtPeriodEnd: true })
      .where(eq(subscription.id, sid))
    expect(scopedFailures(await runAnnualGrants(db, now, { workspaceIds: [ws] }))).toEqual([])
    const first = await grants()
    expect(first).toHaveLength(3)
    expect(first.map((g) => g.sourceRef).sort()).toEqual([0, 1, 2].map((n) => `${paid}:${n}`))
    expect(first.filter((g) => g.status === 'expired')).toHaveLength(1)
    expect(first.find((g) => g.sourceRef === `${paid}:1`)?.expiresAt).toEqual(
      new Date(subscriptionMonthAnchor(start, 2).getTime() + 86_400_000),
    )
    const before = await ledger()
    await Promise.all([
      runAnnualGrants(db, now, { workspaceIds: [ws] }),
      runAnnualGrants(db, now, { workspaceIds: [ws] }),
    ])
    expect(await grants()).toEqual(first)
    expect(await ledger()).toEqual(before)
    expect(scopedFailures(await runCreditReconciliation(db, { workspaceIds: [ws] }))).toEqual([])
  })
  it('uses the injected cron clock for retrospective expiration, independent of the database clock', async () => {
    const futureStart = new Date('2030-01-31T12:00:00Z')
    const futureEnd = new Date('2031-01-31T12:00:00Z')
    await db
      .update(payment)
      .set({ periodStart: futureStart, periodEnd: futureEnd })
      .where(eq(payment.id, paid))
    await db
      .update(subscription)
      .set({ currentPeriodStart: futureStart, currentPeriodEnd: futureEnd })
      .where(eq(subscription.id, sid))
    expect(
      scopedFailures(
        await runAnnualGrants(db, new Date('2030-04-02T12:00:00Z'), { workspaceIds: [ws] }),
      ),
    ).toEqual([])
    const batches = await grants()
    expect(batches).toHaveLength(3)
    expect(batches.filter((g) => g.status === 'expired')).toHaveLength(2)
    expect(await getCreditBalance(db, ws)).toMatchObject({ available: 10 })
  })
  it.each(['paused', 'expired', 'canceled'] as const)(
    'stops grants for terminated or paused %s',
    async (status) => {
      await db
        .update(subscription)
        .set({ status, cancelAtPeriodEnd: false })
        .where(eq(subscription.id, sid))
      await runAnnualGrants(db, now, { workspaceIds: [ws] })
      expect(await grants()).toEqual([])
    },
  )
  it('does not grant a future or fully refunded period; partial refunds grant the unrefunded share', async () => {
    await db
      .update(payment)
      .set({ periodStart: subscriptionMonthAnchor(now, 1) })
      .where(eq(payment.id, paid))
    expect(scopedFailures(await runAnnualGrants(db, now, { workspaceIds: [ws] }))).toEqual([])
    expect(await grants()).toEqual([])
    await db
      .update(payment)
      .set({ periodStart: start, status: 'refunded', refundedAmount: 1000 })
      .where(eq(payment.id, paid))
    expect(scopedFailures(await runAnnualGrants(db, now, { workspaceIds: [ws] }))).toEqual([])
    expect(await grants()).toEqual([])
    // 退款 50%：批次记录原始 10，按比例回收后保留 floor(10 × 0.5) = 5（Q6）
    await db
      .update(payment)
      .set({ status: 'partially_refunded', refundedAmount: 500 })
      .where(eq(payment.id, paid))
    expect(scopedFailures(await runAnnualGrants(db, now, { workspaceIds: [ws] }))).toEqual([])
    const scaled = await grants()
    expect(scaled.length).toBeGreaterThan(0)
    expect(scaled.every((row) => row.amount === 10)).toBe(true)
    // 已过账期的月份随后被同一 cron 过期，只核对仍有效批次的保留份额
    const active = scaled.filter((row) => row.status === 'active')
    expect(active.length).toBeGreaterThan(0)
    expect(active.every((row) => row.remaining === 5)).toBe(true)
  })
  it('expiration leaves held allocation for later release without restoring balance', async () => {
    const batch = await grant(db, { workspaceId: ws, source: 'admin', sourceRef: id(), amount: 10 })
    const reservation = await hold(db, {
      workspaceId: ws,
      userId: uid,
      amount: 4,
      refType: 'ai_message',
      refId: id(),
    })
    // Fixture-only time travel; production mutations remain in credits.
    await db
      .update(creditGrant)
      .set({ expiresAt: new Date(now.getTime() - 1000) })
      .where(eq(creditGrant.id, batch.id))
    await runCreditExpiration(db, now, { workspaceIds: [ws] })
    const before = await ledger()
    await runCreditExpiration(db, now, { workspaceIds: [ws] })
    expect(await ledger()).toEqual(before)
    await release(db, { workspaceId: ws, holdId: reservation.id })
    expect(await getCreditBalance(db, ws)).toMatchObject({ available: 0, held: 0 })
    expect(scopedFailures(await runCreditReconciliation(db, { workspaceIds: [ws] }))).toEqual([])
  })
  it('registered sweep settles once; unregistered, null expiry and failing handlers retain holds and alert', async () => {
    await grant(db, { workspaceId: ws, source: 'admin', sourceRef: id(), amount: 100 })
    const reserve = (refType: 'ai_message' | 'ai_task', expiresAt: Date | null) =>
      hold(db, {
        workspaceId: ws,
        userId: uid,
        amount: 4,
        refType,
        refId: id(),
        expiresAt,
      })
    const elapsed = new Date(now.getTime() - 1000)
    const a = await reserve('ai_message', elapsed)
    const b = await reserve('ai_task', elapsed)
    const c = await reserve('ai_task', null)
    const alert = vi.fn()
    const dispose = registerHoldSweeper('ai_message', async ({ db, tx, hold: h }) => {
      await release(db, { workspaceId: h.workspaceId, holdId: h.id }, tx)
    })
    disposers.push(dispose)
    // 只结算本空间的预扣：共用库里别的用例的到期预扣不交给本用例登记的处理器
    const workspaceIds = [ws]
    expect(scopedFailures(await runHoldSweep(db, now, { alert, workspaceIds }))).toHaveLength(1)
    expect(alert).toHaveBeenCalled()
    const before = await ledger()
    await runHoldSweep(db, now, { workspaceIds })
    expect(await ledger()).toEqual(before)
    expect((await db.select().from(creditHold).where(eq(creditHold.id, a.id)))[0]?.status).toBe(
      'released',
    )
    dispose()
    disposers.push(
      registerHoldSweeper('ai_task', async ({ db, tx, hold: h }) => {
        await release(db, { workspaceId: h.workspaceId, holdId: h.id }, tx)
        throw new Error('business failed')
      }),
    )
    expect(scopedFailures(await runHoldSweep(db, now, { workspaceIds }))).toHaveLength(1)
    expect(
      (
        await db
          .select()
          .from(creditHold)
          .where(inArray(creditHold.id, [b.id, c.id]))
      ).every((h) => h.status === 'held'),
    ).toBe(true)
  })
  it('remote reconciliation runs outside transactions, preserves PayPal cancel intent and creates no payments', async () => {
    await db.update(planPrice).set({ provider: 'paypal' }).where(eq(planPrice.id, price))
    await db
      .update(subscription)
      .set({ provider: 'paypal', status: 'canceled', cancelAtPeriodEnd: true })
      .where(eq(subscription.id, sid))
    let inTx = false
    const original = db.transaction.bind(db)
    const spy = vi.spyOn(db, 'transaction').mockImplementation(async (callback, config) =>
      original(async (tx) => {
        inTx = true
        try {
          return await callback(tx)
        } finally {
          inTx = false
        }
      }, config),
    )
    const snapshot: SubscriptionSnapshot = {
      providerSubscriptionId: sid,
      providerCustomerId: null,
      providerPriceId: price,
      status: 'paused',
      remoteStatus: 'SUSPENDED',
      currentPeriodStart: null,
      currentPeriodEnd: null,
      cancelAtPeriodEnd: false,
      canceledAt: null,
      trialEnd: null,
      pastDueSince: null,
      metadata: { workspaceId: id(), userId: id(), planPriceId: id() },
      raw: {},
    }
    const getSubscription = vi.fn(async () => {
      expect(inTx).toBe(false)
      return snapshot
    })
    const cancelSubscription = vi.fn(async () => {
      expect(inTx).toBe(false)
    })
    const provider = {
      id: 'paypal',
      getSubscription,
      cancelSubscription,
    } as unknown as PaymentProvider
    try {
      expect(
        scopedFailures(
          await runSubscriptionReconciliation(
            db,
            { paypal: provider },
            { now: () => now, workspaceIds: [ws] },
          ),
        ),
      ).toEqual([])
      const [sub] = await db.select().from(subscription).where(eq(subscription.id, sid))
      expect(sub).toMatchObject({
        workspaceId: ws,
        status: 'canceled',
        cancelAtPeriodEnd: true,
        currentPeriodEnd: end,
      })
      expect(cancelSubscription).not.toHaveBeenCalled()
      await db
        .update(subscription)
        .set({ currentPeriodEnd: new Date(now.getTime() - 1000) })
        .where(eq(subscription.id, sid))
      await runSubscriptionReconciliation(
        db,
        { paypal: provider },
        { now: () => now, workspaceIds: [ws] },
      )
      expect(cancelSubscription).toHaveBeenCalledWith(
        sid,
        expect.objectContaining({ atPeriodEnd: false }),
      )
      getSubscription.mockResolvedValue({ ...snapshot, providerSubscriptionId: id() })
      expect(
        scopedFailures(
          await runSubscriptionReconciliation(
            db,
            { paypal: provider },
            { now: () => now, workspaceIds: [ws] },
          ),
        ),
      ).toHaveLength(1)
      expect(await db.select().from(payment).where(eq(payment.workspaceId, ws))).toHaveLength(1)
      expect(await grants()).toHaveLength(0)
      await db.insert(subscription).values({
        id: id(),
        workspaceId: ws,
        planId: pid,
        planPriceId: price,
        provider: 'paypal',
        providerSubscriptionId: id(),
        status: 'canceled',
        cancelAtPeriodEnd: true,
        currentPeriodEnd: end,
        lastEventAt: start,
      })
      getSubscription.mockResolvedValue(snapshot)
      const mixed = await runSubscriptionReconciliation(
        db,
        { paypal: provider },
        { now: () => now, workspaceIds: [ws] },
      )
      expect(scopedFailures(mixed)).toHaveLength(1)
      expect(mixed.processed).toBeGreaterThanOrEqual(1)
    } finally {
      spy.mockRestore()
    }
  })
  it('terminal-cancels an elapsed PayPal period-end cancellation once; terminal remote state is never cancelled again', async () => {
    const elapsed = new Date(now.getTime() - 1000)
    await db.update(planPrice).set({ provider: 'paypal' }).where(eq(planPrice.id, price))
    await db
      .update(subscription)
      .set({
        provider: 'paypal',
        status: 'canceled',
        cancelAtPeriodEnd: true,
        currentPeriodEnd: elapsed,
      })
      .where(eq(subscription.id, sid))
    // 模拟 PayPal：周期末取消先 suspend，已 CANCELLED 的订阅再 cancel 会返回 422
    let remote: 'SUSPENDED' | 'CANCELLED' = 'SUSPENDED'
    const snapshot = (): SubscriptionSnapshot => ({
      providerSubscriptionId: sid,
      providerCustomerId: null,
      providerPriceId: price,
      status: remote === 'CANCELLED' ? 'canceled' : 'paused',
      remoteStatus: remote,
      currentPeriodStart: start,
      currentPeriodEnd: elapsed,
      cancelAtPeriodEnd: false,
      canceledAt: remote === 'CANCELLED' ? now : null,
      trialEnd: null,
      pastDueSince: null,
      metadata: null,
      raw: { status: remote },
    })
    const getSubscription = vi.fn(async () => snapshot())
    const cancelSubscription = vi.fn(async () => {
      if (remote === 'CANCELLED') throw new Error('PayPal HTTP request failed (422)')
      remote = 'CANCELLED'
    })
    const provider = {
      id: 'paypal',
      getSubscription,
      cancelSubscription,
    } as unknown as PaymentProvider
    for (let round = 0; round < 2; round++)
      expect(
        scopedFailures(
          await runSubscriptionReconciliation(
            db,
            { paypal: provider },
            { now: () => now, workspaceIds: [ws] },
          ),
        ),
      ).toEqual([])
    expect(cancelSubscription).toHaveBeenCalledTimes(1)
    expect(cancelSubscription).toHaveBeenCalledWith(
      sid,
      expect.objectContaining({ atPeriodEnd: false }),
    )
    const [sub] = await db.select().from(subscription).where(eq(subscription.id, sid))
    expect(sub).toMatchObject({ status: 'canceled' })
    expect(sub?.raw).toEqual({ status: 'CANCELLED' })

    // 远端已因 CANCELLED 回调终止：对账只读取状态，不再调用 cancel
    cancelSubscription.mockClear()
    await db
      .update(subscription)
      .set({ status: 'canceled', cancelAtPeriodEnd: true })
      .where(eq(subscription.id, sid))
    expect(
      scopedFailures(
        await runSubscriptionReconciliation(
          db,
          { paypal: provider },
          { now: () => now, workspaceIds: [ws] },
        ),
      ),
    ).toEqual([])
    expect(cancelSubscription).not.toHaveBeenCalled()
  })

  it('clears contacts only 30 days after rejection or refund completion, never pending or approved', async () => {
    const old = new Date(now.getTime() - 31 * 86_400_000)
    const recent = new Date(now.getTime() - 29 * 86_400_000)
    const rows = [
      { status: 'rejected' as const, reviewedAt: old, updatedAt: recent },
      { status: 'refunded' as const, reviewedAt: old, updatedAt: old },
      { status: 'refunded' as const, reviewedAt: old, updatedAt: recent },
      { status: 'approved' as const, reviewedAt: old, updatedAt: old },
      { status: 'pending' as const, reviewedAt: null, updatedAt: old },
    ].map((r) => ({
      ...r,
      id: id(),
      workspaceId: ws,
      userId: uid,
      paymentId: paid,
      reason: 'test',
      contactEmail: 'private@example.test',
    }))
    await db.insert(refundRequest).values(rows)
    await clearResolvedRefundContacts(db, now, { workspaceIds: [ws] })
    const contacts = await db.select().from(refundRequest).where(eq(refundRequest.workspaceId, ws))
    expect(
      contacts
        .filter((r) => r.contactEmail === null)
        .map((r) => r.id)
        .sort(),
    ).toEqual(
      rows
        .slice(0, 2)
        .map((r) => r.id)
        .sort(),
    )
  })
  it('hold sweep caps each round, settles the earliest expiry first and never settles a 1970 expiry', async () => {
    await grant(db, { workspaceId: ws, source: 'admin', sourceRef: id(), amount: 100 })
    const reserve = (expiresAt: Date) =>
      hold(db, {
        workspaceId: ws,
        userId: uid,
        amount: 1,
        refType: 'ai_message',
        refId: id(),
        expiresAt,
      })
    const later = await reserve(new Date(now.getTime() - 1000))
    const earliest = await reserve(new Date(now.getTime() - 3000))
    const middle = await reserve(new Date(now.getTime() - 2000))
    const corrupted = await reserve(new Date(now.getTime() - 4000))
    await db
      .update(creditHold)
      .set({ expiresAt: new Date(0) })
      .where(eq(creditHold.id, corrupted.id))
    disposers.push(
      registerHoldSweeper('ai_message', async ({ db, tx, hold: h }) => {
        await release(db, { workspaceId: h.workspaceId, holdId: h.id }, tx)
      }),
    )
    const status = async () =>
      Object.fromEntries(
        (await db.select().from(creditHold).where(eq(creditHold.workspaceId, ws))).map((row) => [
          row.id,
          row.status,
        ]),
      )
    // 上限与排序只在本空间内验证，不依赖库里没有更早到期的遗留预扣
    const workspaceIds = [ws]
    const first = await runHoldSweep(db, now, { cap: 2, workspaceIds })
    expect(first.guard).toMatchObject({ processed: 2, capReached: true })
    expect(first.guard?.tripped).toContainEqual(
      expect.objectContaining({ reason: 'rows-out-of-range' }),
    )
    expect(await status()).toMatchObject({
      [earliest.id]: 'released',
      [middle.id]: 'released',
      [later.id]: 'held',
      [corrupted.id]: 'held',
    })
    await runHoldSweep(db, now, { cap: 2, workspaceIds })
    expect(await status()).toMatchObject({ [later.id]: 'released', [corrupted.id]: 'held' })
    // 应用时钟偏差超过 5 分钟：整轮不执行
    expect(
      (await runHoldSweep(db, new Date(now.getTime() + 600_000), { workspaceIds })).guard?.tripped,
    ).toEqual([{ reason: 'clock-skew' }])
  })
  // 生产 cron 不传 workspaceIds：候选查询须与加入该选项前逐字相同（文本取自加入前的实现；
  // 列清单随表结构变化，与本选项无关，从 from 开始比较）
  const HOLD_CANDIDATES =
    ' from "credit_hold" where ("credit_hold"."status" = $1 and ("credit_hold"."expires_at" >= $2 and "credit_hold"."expires_at" <= $3)) order by "credit_hold"."expires_at" asc, "credit_hold"."id" asc limit $4'
  const recording = () => {
    const queries: { query: string; params: unknown[] }[] = []
    const recorded = createDb(
      { connectionString: url },
      { debug: (_connection, query, params) => queries.push({ query, params }) },
    )
    const candidates = () => {
      const found = queries.filter(
        (q) => q.query.startsWith('select "id", ') && q.query.includes('order by "credit_hold"'),
      )
      queries.length = 0
      expect(found).toHaveLength(1)
      const [{ query, params }] = found as [(typeof queries)[0]]
      return { query: query.slice(query.indexOf(' from "credit_hold"')), params }
    }
    return { db: recorded, candidates }
  }
  it('hold sweep: without workspaceIds the candidate query is unchanged', async () => {
    const { db: recorded, candidates } = recording()
    try {
      // cleanup-scope: unscoped-ok 上限为 0，只执行探测与候选查询，不结算任何预扣
      expect(await runHoldSweep(recorded, now, { cap: 0 })).toMatchObject({ processed: 0 })
      const query = candidates()
      expect(query.query).toBe(HOLD_CANDIDATES)
      // postgres.js 把数字参数序列化为文本
      expect(query.params).toEqual(['held', expect.any(String), expect.any(String), '0'])
    } finally {
      await recorded.$client.end()
    }
  })
  it('hold sweep: workspaceIds only narrows candidates; an earlier hold outside the scope stays held', async () => {
    const { db: recorded, candidates } = recording()
    const other = id()
    await db.insert(organization).values({ id: other, name: 'Cron other', slug: other })
    await db.insert(member).values({ id: id(), userId: uid, organizationId: other, role: 'owner' })
    try {
      const reserve = async (workspaceId: string, expiresAt: Date) => {
        await grant(db, { workspaceId, source: 'admin', sourceRef: id(), amount: 10 })
        return hold(db, {
          workspaceId,
          userId: uid,
          amount: 1,
          refType: 'ai_message',
          refId: id(),
          expiresAt,
        })
      }
      const outside = await reserve(other, new Date(now.getTime() - 3000))
      const inside = await reserve(ws, new Date(now.getTime() - 1000))
      const handler = vi.fn(async ({ db, tx, hold: h }: Parameters<HoldSweepHandler>[0]) => {
        await release(db, { workspaceId: h.workspaceId, holdId: h.id }, tx)
      })
      disposers.push(registerHoldSweeper('ai_message', handler))
      expect(await runHoldSweep(recorded, now, { cap: 1, workspaceIds: [ws] })).toMatchObject({
        processed: 1,
        failures: [],
      })
      // 收窄后只多一个空间条件，其余文本不变
      const scoped = candidates()
      expect(scoped.query).toBe(
        HOLD_CANDIDATES.replace(
          '"expires_at" <= $3))',
          '"expires_at" <= $3) and "credit_hold"."workspace_id" in ($4))',
        ).replace('limit $4', 'limit $5'),
      )
      expect(scoped.params.slice(3)).toEqual([ws, '1'])
      // 只有范围内的预扣交给处理器；范围外更早到期的预扣保持 held
      expect(handler.mock.calls.map(([context]) => context.hold.id)).toEqual([inside.id])
      const statuses = async () =>
        Object.fromEntries(
          (
            await db
              .select()
              .from(creditHold)
              .where(inArray(creditHold.id, [inside.id, outside.id]))
          ).map((row) => [row.id, row.status]),
        )
      expect(await statuses()).toEqual({ [inside.id]: 'released', [outside.id]: 'held' })
      // 空范围不选任何预扣
      expect(await runHoldSweep(recorded, now, { workspaceIds: [] })).toMatchObject({
        processed: 0,
      })
      expect(candidates().query).toContain('"expires_at" <= $3) and false)')
      expect(handler).toHaveBeenCalledTimes(1)
      expect((await statuses())[outside.id]).toBe('held')
    } finally {
      await recorded.$client.end()
      const holds = await db.select().from(creditHold).where(eq(creditHold.workspaceId, other))
      if (holds.length)
        await db.delete(creditHoldAllocation).where(
          inArray(
            creditHoldAllocation.holdId,
            holds.map((h) => h.id),
          ),
        )
      for (const table of [creditLedger, creditHold, creditGrant])
        await db.delete(table).where(eq(table.workspaceId, other))
      await migrator.delete(auditLog).where(eq(auditLog.workspaceId, other))
      await db.delete(member).where(eq(member.organizationId, other))
      await db.delete(organization).where(eq(organization.id, other))
    }
  })
  // runCreditExpiration、runSubscriptionReconciliation、clearResolvedRefundContacts 的 workspaceIds（仅供测试）。
  // 生产 cron 不传：候选查询须与加入该选项前逐字相同（文本取自加入前的实现，在其上运行本用例通过）。
  const SUBSCRIPTION_STATUS =
    '("subscription"."status" in ($1, $2, $3, $4) or ("subscription"."status" = $5 and "subscription"."cancel_at_period_end" = $6 and coalesce("subscription"."raw"->>\'status\', \'\') not in (\'canceled\', \'incomplete_expired\', \'CANCELLED\', \'EXPIRED\')))'
  const CANDIDATES = {
    expiration:
      'select "workspace_id" from "credit_grant" where ("credit_grant"."status" = $1 and "credit_grant"."expires_at" >= $2 and "credit_grant"."expires_at" <= $3) group by "credit_grant"."workspace_id" order by min("credit_grant"."expires_at") asc, "credit_grant"."workspace_id" asc limit $4',
    // 列清单随表结构变化，与本选项无关，从 from 开始比较
    subscription: ` from "subscription" where ${SUBSCRIPTION_STATUS} order by "subscription"."current_period_end" asc nulls last, "subscription"."id" asc`,
    refund: `update "refund_request" set "contact_email" = $1, "updated_at" = $2 where ("refund_request"."id" in (select "id" from "refund_request" where (("refund_request"."contact_email" is not null and "refund_request"."status" in ($3, $4)) and case when "refund_request"."status"='rejected'
    then coalesce("refund_request"."reviewed_at", "refund_request"."updated_at") else "refund_request"."updated_at" end >= $5::timestamptz and case when "refund_request"."status"='rejected'
    then coalesce("refund_request"."reviewed_at", "refund_request"."updated_at") else "refund_request"."updated_at" end < $6::timestamptz) order by case when "refund_request"."status"='rejected'
    then coalesce("refund_request"."reviewed_at", "refund_request"."updated_at") else "refund_request"."updated_at" end asc, "refund_request"."id" asc limit $7) and "refund_request"."contact_email" is not null) returning "id"`,
    annual:
      'select distinct "payment"."workspace_id" from "payment" inner join "plan_price" on "plan_price"."id" = "payment"."plan_price_id" where ("payment"."status" in ($1, $2) and "payment"."refunded_amount" < "payment"."amount" and "payment"."kind" in ($3, $4) and "plan_price"."interval" = $5 and "payment"."period_start" <= $6)',
    reconciliation: 'select count(*)::int from "organization"',
  }
  const CANDIDATE_QUERY: Record<keyof typeof CANDIDATES, (query: string) => boolean> = {
    expiration: (query) => query.startsWith('select "workspace_id" from "credit_grant"'),
    subscription: (query) =>
      query.startsWith('select "id", ') && query.includes(' asc nulls last, '),
    refund: (query) => query.startsWith('update "refund_request" set "contact_email"'),
    annual: (query) => query.startsWith('select distinct "payment"."workspace_id" from "payment"'),
    reconciliation: (query) => query.startsWith('select count(*)::int from "organization"'),
  }
  /** 记录查询；candidate 取出本轮唯一的候选查询（订阅的列清单之前的部分去掉） */
  const recordCandidates = (connectionString: string, options: { max?: number } = {}) => {
    const queries: { query: string; params: unknown[] }[] = []
    const recorded = createDb(connectionString, {
      ...options,
      debug: (_connection, query, params) => queries.push({ query, params }),
    })
    const candidate = (kind: keyof typeof CANDIDATES) => {
      const found = queries.filter(({ query }) => CANDIDATE_QUERY[kind](query))
      queries.length = 0
      expect(found).toHaveLength(1)
      const [{ query, params }] = found as [(typeof queries)[0]]
      return {
        query: kind === 'subscription' ? query.slice(query.indexOf(' from "subscription"')) : query,
        params,
      }
    }
    return { db: recorded, candidate }
  }
  it('expiration, subscription reconciliation and refund contact cleanup: without workspaceIds the candidate queries are unchanged', async () => {
    // 单连接上手动开启事务，先建同名临时表遮蔽三张真表（临时表在 search_path 中优先），最后回滚：
    // 不限范围的调用只读到空表，不同步、不过期、不清理任何真实行，也不会锁住别的用例的行。
    // 建表（like …）会在事务期间对三张真表持有 AccessShareLock，同时跑迁移会被挡住，直到本用例回滚。
    // app 账号没有建临时表的权限，这里用 migrator 连接；查询文本与账号无关。
    const { db: recorded, candidate } = recordCandidates(testEnv.MIGRATION_DATABASE_URL ?? '', {
      max: 1,
    })
    const reconcile = vi.fn()
    const provider = {
      id: 'paypal',
      getSubscription: reconcile,
      cancelSubscription: reconcile,
    } as unknown as PaymentProvider
    await recorded.$client`begin`
    try {
      for (const table of ['credit_grant', 'subscription', 'refund_request'])
        await recorded.$client.unsafe(
          `create temp table ${table} (like ${table} including all) on commit drop`,
        )
      // cleanup-scope: unscoped-ok 只作用于回滚的事务内的空临时表，上限为 0
      expect(await runCreditExpiration(recorded, now, { cap: 0 })).toMatchObject({ processed: 0 })
      const expiration = candidate('expiration')
      expect(expiration.query).toBe(CANDIDATES.expiration)
      // postgres.js 把数字参数序列化为文本
      expect(expiration.params).toEqual(['active', expect.any(String), expect.any(String), '0'])
      expect(
        // cleanup-scope: unscoped-ok 只作用于回滚的事务内的空临时表，不调用支付渠道
        await runSubscriptionReconciliation(recorded, { paypal: provider }, { now: () => now }),
      ).toMatchObject({ processed: 0, failures: [] })
      const reconciliation = candidate('subscription')
      expect(reconciliation.query).toBe(CANDIDATES.subscription)
      expect(reconciliation.params).toEqual([
        'active',
        'trialing',
        'past_due',
        'paused',
        'canceled',
        't',
      ])
      expect(reconcile).not.toHaveBeenCalled()
      // cleanup-scope: unscoped-ok 只作用于回滚的事务内的空临时表，上限为 0
      expect(await clearResolvedRefundContacts(recorded, now, { cap: 0 })).toMatchObject({
        cleared: 0,
      })
      const refund = candidate('refund')
      expect(refund.query).toBe(CANDIDATES.refund)
      expect(refund.params).toEqual([
        null,
        expect.any(String),
        'rejected',
        'refunded',
        expect.any(String),
        expect.any(String),
        '0',
      ])
    } finally {
      await recorded.$client`rollback`
      await recorded.$client.end()
    }
  })
  it('credit expiration: workspaceIds only narrows candidates; an earlier expiry outside the scope stays active', async () => {
    const { db: recorded, candidate } = recordCandidates(url)
    const other = await otherWorkspace()
    const due = async (workspaceId: string, expiresAt: Date) => {
      const batch = await grant(db, { workspaceId, source: 'admin', sourceRef: id(), amount: 5 })
      // Fixture-only time travel; production mutations remain in credits.
      await db.update(creditGrant).set({ expiresAt }).where(eq(creditGrant.id, batch.id))
      return batch
    }
    const outside = await due(other, new Date(now.getTime() - 3000))
    const inside = await due(ws, new Date(now.getTime() - 1000))
    const statuses = async () =>
      Object.fromEntries(
        (
          await db
            .select()
            .from(creditGrant)
            .where(inArray(creditGrant.id, [inside.id, outside.id]))
        ).map((row) => [row.id, row.status]),
      )
    try {
      expect(
        await runCreditExpiration(recorded, now, { cap: 1, workspaceIds: [ws] }),
      ).toMatchObject({ processed: 1, failures: [] })
      // 收窄后只多一个空间条件，其余文本不变
      const scoped = candidate('expiration')
      expect(scoped.query).toBe(
        CANDIDATES.expiration
          .replace(
            '"expires_at" <= $3)',
            '"expires_at" <= $3 and "credit_grant"."workspace_id" in ($4))',
          )
          .replace('limit $4', 'limit $5'),
      )
      expect(scoped.params.slice(3)).toEqual([ws, '1'])
      expect(await statuses()).toEqual({ [inside.id]: 'expired', [outside.id]: 'active' })
      // 空范围与不存在的空间都不选任何批次
      expect(await runCreditExpiration(recorded, now, { workspaceIds: [] })).toMatchObject({
        processed: 0,
        failures: [],
      })
      expect(candidate('expiration').query).toContain('"expires_at" <= $3 and false)')
      expect(await runCreditExpiration(recorded, now, { workspaceIds: [id()] })).toMatchObject({
        processed: 0,
        failures: [],
      })
      expect((await statuses())[outside.id]).toBe('active')
    } finally {
      await recorded.$client.end()
    }
  })
  it('subscription reconciliation: workspaceIds only narrows candidates; subscriptions outside the scope are not read, synced or cancelled', async () => {
    const { db: recorded, candidate } = recordCandidates(url)
    const other = await otherWorkspace()
    await db.update(planPrice).set({ provider: 'paypal' }).where(eq(planPrice.id, price))
    await db
      .update(subscription)
      .set({
        provider: 'paypal',
        status: 'canceled',
        cancelAtPeriodEnd: true,
        currentPeriodEnd: new Date(now.getTime() - 1000),
      })
      .where(eq(subscription.id, sid))
    // 范围外：到期更早、同样待取消的 PayPal 订阅
    const outside = id()
    await db.insert(subscription).values({
      id: outside,
      workspaceId: other,
      planId: pid,
      planPriceId: price,
      provider: 'paypal',
      providerSubscriptionId: outside,
      status: 'canceled',
      cancelAtPeriodEnd: true,
      currentPeriodStart: start,
      currentPeriodEnd: new Date(now.getTime() - 2000),
      lastEventAt: start,
    })
    const [before] = await db.select().from(subscription).where(eq(subscription.id, outside))
    const cancelled = new Set<string>()
    const getSubscription = vi.fn(
      async (subscriptionId: string): Promise<SubscriptionSnapshot> => ({
        providerSubscriptionId: subscriptionId,
        providerCustomerId: null,
        providerPriceId: price,
        status: cancelled.has(subscriptionId) ? 'canceled' : 'paused',
        remoteStatus: cancelled.has(subscriptionId) ? 'CANCELLED' : 'SUSPENDED',
        currentPeriodStart: start,
        currentPeriodEnd: new Date(now.getTime() - 1000),
        cancelAtPeriodEnd: false,
        canceledAt: null,
        trialEnd: null,
        pastDueSince: null,
        metadata: null,
        raw: {},
      }),
    )
    const cancelSubscription = vi.fn(async (subscriptionId: string) => {
      cancelled.add(subscriptionId)
    })
    const provider = {
      id: 'paypal',
      getSubscription,
      cancelSubscription,
    } as unknown as PaymentProvider
    try {
      const result = await runSubscriptionReconciliation(
        recorded,
        { paypal: provider },
        { now: () => now, cap: 1, workspaceIds: [ws] },
      )
      expect(result).toMatchObject({ processed: 1, failures: [] })
      expect(result.guard).toMatchObject({ processed: 1, capReached: false })
      // 收窄后只多一个空间条件，其余文本不变
      const scoped = candidate('subscription')
      expect(scoped.query).toBe(
        CANDIDATES.subscription.replace(
          SUBSCRIPTION_STATUS,
          `(${SUBSCRIPTION_STATUS} and "subscription"."workspace_id" in ($7))`,
        ),
      )
      expect(scoped.params.slice(6)).toEqual([ws])
      // 只读取、取消范围内的订阅；范围外的订阅不读远端、不同步、不建客户
      const remoteIds = () => getSubscription.mock.calls.map(([subscriptionId]) => subscriptionId)
      expect(new Set(remoteIds())).toEqual(new Set([sid]))
      expect(cancelSubscription.mock.calls.map(([subscriptionId]) => subscriptionId)).toEqual([sid])
      // 空范围与不存在的空间都不选任何订阅
      getSubscription.mockClear()
      expect(
        await runSubscriptionReconciliation(
          recorded,
          { paypal: provider },
          { now: () => now, workspaceIds: [] },
        ),
      ).toMatchObject({ processed: 0, failures: [] })
      expect(candidate('subscription').query).toContain(' and false)')
      expect(
        await runSubscriptionReconciliation(
          recorded,
          { paypal: provider },
          { now: () => now, workspaceIds: [id()] },
        ),
      ).toMatchObject({ processed: 0, failures: [] })
      expect(getSubscription).not.toHaveBeenCalled()
      expect(cancelSubscription).toHaveBeenCalledTimes(1)
      expect((await db.select().from(subscription).where(eq(subscription.id, outside)))[0]).toEqual(
        before,
      )
      expect(
        await db.select().from(billingCustomer).where(eq(billingCustomer.workspaceId, other)),
      ).toEqual([])
    } finally {
      await recorded.$client.end()
    }
  })
  it('refund contact cleanup: workspaceIds only narrows candidates; an older contact outside the scope is kept', async () => {
    const { db: recorded, candidate } = recordCandidates(url)
    const other = await otherWorkspace()
    // 范围外空间的已结束订阅与退款付款（不在订阅对账的候选里）
    const otherSubscription = id()
    await db.insert(subscription).values({
      id: otherSubscription,
      workspaceId: other,
      planId: pid,
      planPriceId: price,
      provider: 'stripe',
      providerSubscriptionId: otherSubscription,
      status: 'canceled',
      currentPeriodStart: start,
      currentPeriodEnd: end,
      lastEventAt: start,
    })
    const otherPayment = id()
    await db.insert(payment).values({
      id: otherPayment,
      workspaceId: other,
      subscriptionId: otherSubscription,
      planPriceId: price,
      provider: 'stripe',
      providerPaymentId: otherPayment,
      kind: 'initial',
      status: 'refunded',
      amount: 1000,
      currency: 'USD',
      paidAt: start,
    })
    const resolved = (workspaceId: string, paymentId: string, days: number) => {
      const at = new Date(now.getTime() - days * 86_400_000)
      return {
        id: id(),
        workspaceId,
        userId: uid,
        paymentId,
        reason: 'test',
        status: 'refunded' as const,
        reviewedAt: at,
        updatedAt: at,
        contactEmail: 'private@example.test',
      }
    }
    const outside = resolved(other, otherPayment, 40)
    const inside = resolved(ws, paid, 35)
    await db.insert(refundRequest).values([outside, inside])
    const contacts = async () =>
      Object.fromEntries(
        (
          await db
            .select()
            .from(refundRequest)
            .where(inArray(refundRequest.id, [inside.id, outside.id]))
        ).map((row) => [row.id, row.contactEmail]),
      )
    try {
      expect(
        await clearResolvedRefundContacts(recorded, now, { cap: 1, workspaceIds: [ws] }),
      ).toMatchObject({ cleared: 1, guard: { capReached: true } })
      // 收窄后只多一个空间条件，其余文本不变
      const scoped = candidate('refund')
      expect(scoped.query).toBe(
        CANDIDATES.refund
          .replace(
            '< $6::timestamptz)',
            '< $6::timestamptz and "refund_request"."workspace_id" in ($7))',
          )
          .replace('limit $7', 'limit $8'),
      )
      expect(scoped.params.slice(6)).toEqual([ws, '1'])
      expect(await contacts()).toEqual({ [inside.id]: null, [outside.id]: 'private@example.test' })
      // 空范围与不存在的空间都不清理任何联系方式
      expect(await clearResolvedRefundContacts(recorded, now, { workspaceIds: [] })).toMatchObject({
        cleared: 0,
      })
      expect(candidate('refund').query).toContain('< $6::timestamptz and false)')
      expect(
        await clearResolvedRefundContacts(recorded, now, { workspaceIds: [id()] }),
      ).toMatchObject({ cleared: 0 })
      expect((await contacts())[outside.id]).toBe('private@example.test')
    } finally {
      await recorded.$client.end()
    }
  })
  it('annual grants and credit reconciliation: without workspaceIds the candidate queries are unchanged', async () => {
    // 单连接上建同名临时表遮蔽 payment 与 organization，断开时自动删除。不限范围的调用只读到空表，
    // 不发放、不过期、不对账任何真实空间，也不写审计或告警。不像上面那样包在一个事务里：积分对账自己开
    // 可重复读的只读事务，不能嵌在已经开始的事务中。
    // app 账号没有建临时表的权限，这里用 migrator 连接；查询文本与账号无关。
    const { db: recorded, candidate } = recordCandidates(testEnv.MIGRATION_DATABASE_URL ?? '', {
      max: 1,
    })
    const alert = vi.fn()
    try {
      for (const table of ['payment', 'organization'])
        await recorded.$client.unsafe(`create temp table ${table} (like ${table} including all)`)
      expect(
        // cleanup-scope: unscoped-ok 只作用于回滚的事务内的空临时表
        await runAnnualGrants(recorded, now, { alert }),
      ).toEqual({ processed: 0, failures: [] })
      const annual = candidate('annual')
      expect(annual.query).toBe(CANDIDATES.annual)
      expect(annual.params).toEqual([
        'succeeded',
        'partially_refunded',
        'initial',
        'renewal',
        'year',
        expect.any(String),
      ])
      expect(
        // cleanup-scope: unscoped-ok 只作用于回滚的事务内的空临时表
        await runCreditReconciliation(recorded, { alert }),
      ).toEqual({ processed: 0, failures: [] })
      const reconciliation = candidate('reconciliation')
      expect(reconciliation.query).toBe(CANDIDATES.reconciliation)
      expect(reconciliation.params).toEqual([])
      expect(alert).not.toHaveBeenCalled()
    } finally {
      await recorded.$client.end()
    }
  })
  it('annual grants: workspaceIds only narrows candidates; an annual payment outside the scope gets no grants', async () => {
    const { db: recorded, candidate } = recordCandidates(url)
    const other = await otherWorkspace()
    // 范围外：同一年付价格、同样已到发放月份的订阅与付款
    const otherSubscription = id()
    await db.insert(subscription).values({
      id: otherSubscription,
      workspaceId: other,
      planId: pid,
      planPriceId: price,
      provider: 'stripe',
      providerSubscriptionId: otherSubscription,
      status: 'active',
      currentPeriodStart: start,
      currentPeriodEnd: end,
      lastEventAt: start,
    })
    const otherPayment = id()
    await db.insert(payment).values({
      id: otherPayment,
      workspaceId: other,
      subscriptionId: otherSubscription,
      planPriceId: price,
      provider: 'stripe',
      providerPaymentId: otherPayment,
      kind: 'initial',
      status: 'succeeded',
      amount: 1000,
      currency: 'USD',
      periodStart: start,
      periodEnd: end,
      paidAt: start,
    })
    const otherGrants = () =>
      db.select().from(creditGrant).where(eq(creditGrant.workspaceId, other))
    const alert = vi.fn()
    try {
      expect(await runAnnualGrants(recorded, now, { alert, workspaceIds: [ws] })).toEqual({
        processed: 3,
        failures: [],
      })
      // 收窄后只多一个空间条件，其余文本不变
      const scoped = candidate('annual')
      expect(scoped.query).toBe(
        CANDIDATES.annual.replace(
          '"payment"."period_start" <= $6)',
          '"payment"."period_start" <= $6 and "payment"."workspace_id" in ($7))',
        ),
      )
      expect(scoped.params.slice(6)).toEqual([ws])
      expect((await grants()).map((g) => g.sourceRef).sort()).toEqual(
        [0, 1, 2].map((n) => `${paid}:${n}`),
      )
      expect(await otherGrants()).toEqual([])
      // 空范围与不存在的空间都不选任何空间
      expect(await runAnnualGrants(recorded, now, { alert, workspaceIds: [] })).toEqual({
        processed: 0,
        failures: [],
      })
      expect(candidate('annual').query).toContain('<= $6 and false)')
      expect(await runAnnualGrants(recorded, now, { alert, workspaceIds: [id()] })).toEqual({
        processed: 0,
        failures: [],
      })
      expect(await otherGrants()).toEqual([])
      expect(alert).not.toHaveBeenCalled()
    } finally {
      await recorded.$client.end()
    }
  })
  it('credit reconciliation: workspaceIds only narrows candidates; a mismatch outside the scope is neither audited nor alerted', async () => {
    const { db: recorded, candidate } = recordCandidates(url)
    const other = await otherWorkspace()
    await grant(db, { workspaceId: ws, source: 'admin', sourceRef: id(), amount: 10 })
    // 范围外：账本与批次不一致的空间
    await grant(db, { workspaceId: other, source: 'admin', sourceRef: id(), amount: 10 })
    await db.insert(creditLedger).values({ workspaceId: other, type: 'adjust', delta: 1 })
    const alert = vi.fn()
    const failedAudits = () =>
      db
        .select()
        .from(auditLog)
        .where(
          and(
            inArray(auditLog.workspaceId, [ws, other]),
            eq(auditLog.action, 'billing.cron.credit_reconciliation.failed'),
          ),
        )
    try {
      expect(await runCreditReconciliation(recorded, { alert, workspaceIds: [ws] })).toEqual({
        processed: 1,
        failures: [],
      })
      // 收窄后只多一个空间条件
      const scoped = candidate('reconciliation')
      expect(scoped.query).toBe(`${CANDIDATES.reconciliation} where "organization"."id" in ($1)`)
      expect(scoped.params).toEqual([ws])
      // 空范围与不存在的空间都不选任何空间
      expect(await runCreditReconciliation(recorded, { alert, workspaceIds: [] })).toEqual({
        processed: 0,
        failures: [],
      })
      expect(candidate('reconciliation').query).toBe(`${CANDIDATES.reconciliation} where false`)
      expect(await runCreditReconciliation(recorded, { alert, workspaceIds: [id()] })).toEqual({
        processed: 0,
        failures: [],
      })
      expect(alert).not.toHaveBeenCalled()
      expect(await failedAudits()).toEqual([])
      // 对照：范围内包含该空间时照常发现差异
      const both = await runCreditReconciliation(recorded, { alert, workspaceIds: [ws, other] })
      expect(both).toMatchObject({ processed: 1, failures: [{ workspaceId: other }] })
      expect(alert).toHaveBeenCalledTimes(1)
      expect((await failedAudits()).map((row) => row.workspaceId)).toEqual([other])
    } finally {
      await recorded.$client.end()
    }
  })
  it('subscription reconciliation caps PayPal cancellations per round, earliest period end first', async () => {
    await db.update(planPrice).set({ provider: 'paypal' }).where(eq(planPrice.id, price))
    const earlier = new Date(now.getTime() - 2000)
    const later = new Date(now.getTime() - 1000)
    await db
      .update(subscription)
      .set({
        provider: 'paypal',
        status: 'canceled',
        cancelAtPeriodEnd: true,
        currentPeriodEnd: later,
      })
      .where(eq(subscription.id, sid))
    const second = id()
    await db.insert(subscription).values({
      id: second,
      workspaceId: ws,
      planId: pid,
      planPriceId: price,
      provider: 'paypal',
      providerSubscriptionId: second,
      status: 'canceled',
      cancelAtPeriodEnd: true,
      currentPeriodStart: start,
      currentPeriodEnd: earlier,
      lastEventAt: start,
    })
    const cancelled = new Set<string>()
    const snapshot = (subscriptionId: string): SubscriptionSnapshot => ({
      providerSubscriptionId: subscriptionId,
      providerCustomerId: null,
      providerPriceId: price,
      status: cancelled.has(subscriptionId) ? 'canceled' : 'paused',
      remoteStatus: cancelled.has(subscriptionId) ? 'CANCELLED' : 'SUSPENDED',
      currentPeriodStart: start,
      currentPeriodEnd: subscriptionId === second ? earlier : later,
      cancelAtPeriodEnd: false,
      canceledAt: null,
      trialEnd: null,
      pastDueSince: null,
      metadata: null,
      raw: {},
    })
    const cancelSubscription = vi.fn(async (subscriptionId: string) => {
      cancelled.add(subscriptionId)
    })
    const provider = {
      id: 'paypal',
      getSubscription: vi.fn(async (subscriptionId: string) => snapshot(subscriptionId)),
      cancelSubscription,
    } as unknown as PaymentProvider
    // 上限与排序只在本空间内验证：库里更早到期的遗留行不会占掉 cap: 1 的唯一名额
    const first = await runSubscriptionReconciliation(
      db,
      { paypal: provider },
      { now: () => now, cap: 1, workspaceIds: [ws] },
    )
    expect(first.guard).toMatchObject({ processed: 1, capReached: true })
    expect(cancelSubscription.mock.calls.map(([subscriptionId]) => subscriptionId)).toEqual([
      second,
    ])
    await runSubscriptionReconciliation(
      db,
      { paypal: provider },
      { now: () => now, cap: 1, workspaceIds: [ws] },
    )
    expect(cancelSubscription.mock.calls.map(([subscriptionId]) => subscriptionId)).toEqual([
      second,
      sid,
    ])
  })
  it('credit expiration skips grants whose expiry is before the floor and reports them', async () => {
    const corrupted = await grant(db, {
      workspaceId: ws,
      source: 'admin',
      sourceRef: id(),
      amount: 5,
    })
    const due = await grant(db, { workspaceId: ws, source: 'admin', sourceRef: id(), amount: 5 })
    await db
      .update(creditGrant)
      .set({ expiresAt: new Date(0) })
      .where(eq(creditGrant.id, corrupted.id))
    await db
      .update(creditGrant)
      .set({ expiresAt: new Date(now.getTime() - 1000) })
      .where(eq(creditGrant.id, due.id))
    // 上限与排序只在本空间内验证：库里更早到期的遗留行不会占掉 cap: 1 的唯一名额
    const result = await runCreditExpiration(db, now, { cap: 1, workspaceIds: [ws] })
    expect(result.guard).toMatchObject({ processed: 1, capReached: true })
    expect(result.guard?.tripped).toContainEqual(
      expect.objectContaining({ reason: 'rows-out-of-range' }),
    )
    const statuses = Object.fromEntries(
      (await db.select().from(creditGrant).where(eq(creditGrant.workspaceId, ws))).map((row) => [
        row.id,
        row.status,
      ]),
    )
    expect(statuses).toMatchObject({ [corrupted.id]: 'active', [due.id]: 'expired' })
  })
  it('refund contact cleanup: retention 0 skips the round, the cap clears the oldest first, 1970 rows are kept', async () => {
    const rows = [
      new Date(now.getTime() - 40 * 86_400_000),
      new Date(now.getTime() - 35 * 86_400_000),
      new Date(0),
    ].map((at) => ({
      id: id(),
      workspaceId: ws,
      userId: uid,
      paymentId: paid,
      reason: 'test',
      status: 'refunded' as const,
      reviewedAt: at,
      updatedAt: at,
      contactEmail: 'private@example.test',
    }))
    await db.insert(refundRequest).values(rows)
    const contacts = async () =>
      Object.fromEntries(
        (await db.select().from(refundRequest).where(eq(refundRequest.workspaceId, ws))).map(
          (row) => [row.id, row.contactEmail],
        ),
      )
    expect(
      await clearResolvedRefundContacts(db, now, { retentionDays: 0, workspaceIds: [ws] }),
    ).toEqual({
      cleared: 0,
      guard: { processed: 0, capReached: false, tripped: [{ reason: 'retention-too-short' }] },
    })
    const [oldest, older, corrupted] = rows.map((row) => row.id) as [string, string, string]
    // 上限与排序只在本空间内验证：库里更早到期的遗留行不会占掉 cap: 1 的唯一名额
    const first = await clearResolvedRefundContacts(db, now, { cap: 1, workspaceIds: [ws] })
    expect(first).toMatchObject({ cleared: 1, guard: { capReached: true } })
    expect(first.guard.tripped).toContainEqual(
      expect.objectContaining({ reason: 'rows-out-of-range' }),
    )
    expect(await contacts()).toMatchObject({
      [oldest]: null,
      [older]: 'private@example.test',
      [corrupted]: 'private@example.test',
    })
    await clearResolvedRefundContacts(db, now, { workspaceIds: [ws] })
    expect(await contacts()).toMatchObject({ [older]: null, [corrupted]: 'private@example.test' })
  })
  it('invariant mismatch is audited and observable', async () => {
    await grant(db, { workspaceId: ws, source: 'admin', sourceRef: id(), amount: 10 })
    await db.insert(creditLedger).values({ workspaceId: ws, type: 'adjust', delta: 1 })
    const alert = vi.fn()
    const result = await runCreditReconciliation(db, { alert, workspaceIds: [ws] })
    expect(scopedFailures(result)).toHaveLength(1)
    // 只对账本空间：失败与告警恰好是本空间这一条
    expect(result.failures).toHaveLength(1)
    expect(alert).toHaveBeenCalledTimes(1)
    expect(alert).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: ws }))
    expect(
      await db
        .select()
        .from(auditLog)
        .where(
          and(
            eq(auditLog.workspaceId, ws),
            eq(auditLog.action, 'billing.cron.credit_reconciliation.failed'),
          ),
        ),
    ).toHaveLength(1)
  })
  it('credit reconciliation rechecks differences under the lock and drops those that are gone', async () => {
    await grant(db, { workspaceId: ws, source: 'admin', sourceRef: id(), amount: 10 })
    const [entry] = await db
      .insert(creditLedger)
      .values({ workspaceId: ws, type: 'adjust', delta: 1 })
      .returning()
    const original = db.transaction.bind(db)
    const spy = vi.spyOn(db, 'transaction').mockImplementationOnce(async (callback, config) => {
      const found = await original(callback, config)
      // 汇总查询之后、复核之前差异消失
      await db.delete(creditLedger).where(eq(creditLedger.id, entry?.id as string))
      return found
    })
    const alert = vi.fn()
    try {
      expect(await runCreditReconciliation(db, { alert, workspaceIds: [ws] })).toEqual({
        processed: 1,
        failures: [],
      })
    } finally {
      spy.mockRestore()
    }
    expect(alert).not.toHaveBeenCalled()
  })
  it('credit reconciliation still reports and audits differences beyond the recheck cap', async () => {
    const scope = [ws, await otherWorkspace(), await otherWorkspace()]
    for (const workspaceId of scope)
      await db.insert(creditLedger).values({ workspaceId, type: 'adjust', delta: -3 })
    const alert = vi.fn()
    const result = await runCreditReconciliation(db, { alert, cap: 1, workspaceIds: scope })
    expect(result.processed).toBe(0)
    expect(result.failures.map((failure) => failure.workspaceId).sort()).toEqual(scope.sort())
    expect(alert).toHaveBeenCalledTimes(3)
    const audits = await db
      .select()
      .from(auditLog)
      .where(
        and(
          inArray(auditLog.workspaceId, scope),
          eq(auditLog.action, 'billing.cron.credit_reconciliation.failed'),
        ),
      )
    expect(audits).toHaveLength(3)
    expect(audits.every((row) => JSON.stringify(row.meta).includes('-3'))).toBe(true)
  })
})

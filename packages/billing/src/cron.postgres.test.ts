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
  runSubscriptionReconciliation,
} from './cron.ts'
import { subscriptionMonthAnchor } from './events.ts'
import type { PaymentProvider, SubscriptionSnapshot } from './provider.ts'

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
afterEach(async () => {
  for (const dispose of disposers.splice(0)) dispose()
  const holds = await db.select().from(creditHold).where(eq(creditHold.workspaceId, ws))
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
    await db.delete(table).where(eq(table.workspaceId, ws))
  await migrator.delete(auditLog).where(eq(auditLog.workspaceId, ws))
  await db.delete(member).where(eq(member.organizationId, ws))
  await db.delete(organization).where(eq(organization.id, ws))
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
    expect(scopedFailures(await runAnnualGrants(db, now))).toEqual([])
    const first = await grants()
    expect(first).toHaveLength(3)
    expect(first.map((g) => g.sourceRef).sort()).toEqual([0, 1, 2].map((n) => `${paid}:${n}`))
    expect(first.filter((g) => g.status === 'expired')).toHaveLength(1)
    expect(first.find((g) => g.sourceRef === `${paid}:1`)?.expiresAt).toEqual(
      new Date(subscriptionMonthAnchor(start, 2).getTime() + 86_400_000),
    )
    const before = await ledger()
    await Promise.all([runAnnualGrants(db, now), runAnnualGrants(db, now)])
    expect(await grants()).toEqual(first)
    expect(await ledger()).toEqual(before)
    expect(scopedFailures(await runCreditReconciliation(db))).toEqual([])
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
    expect(scopedFailures(await runAnnualGrants(db, new Date('2030-04-02T12:00:00Z')))).toEqual([])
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
      await runAnnualGrants(db, now)
      expect(await grants()).toEqual([])
    },
  )
  it('does not grant a future or fully refunded period; partial refunds grant the unrefunded share', async () => {
    await db
      .update(payment)
      .set({ periodStart: subscriptionMonthAnchor(now, 1) })
      .where(eq(payment.id, paid))
    expect(scopedFailures(await runAnnualGrants(db, now))).toEqual([])
    expect(await grants()).toEqual([])
    await db
      .update(payment)
      .set({ periodStart: start, status: 'refunded', refundedAmount: 1000 })
      .where(eq(payment.id, paid))
    expect(scopedFailures(await runAnnualGrants(db, now))).toEqual([])
    expect(await grants()).toEqual([])
    // 退款 50%：批次记录原始 10，按比例回收后保留 floor(10 × 0.5) = 5（Q6）
    await db
      .update(payment)
      .set({ status: 'partially_refunded', refundedAmount: 500 })
      .where(eq(payment.id, paid))
    expect(scopedFailures(await runAnnualGrants(db, now))).toEqual([])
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
    await runCreditExpiration(db, now)
    const before = await ledger()
    await runCreditExpiration(db, now)
    expect(await ledger()).toEqual(before)
    await release(db, { workspaceId: ws, holdId: reservation.id })
    expect(await getCreditBalance(db, ws)).toMatchObject({ available: 0, held: 0 })
    expect(scopedFailures(await runCreditReconciliation(db))).toEqual([])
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
          await runSubscriptionReconciliation(db, { paypal: provider }, { now: () => now }),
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
      await runSubscriptionReconciliation(db, { paypal: provider }, { now: () => now })
      expect(cancelSubscription).toHaveBeenCalledWith(sid, { atPeriodEnd: false })
      getSubscription.mockResolvedValue({ ...snapshot, providerSubscriptionId: id() })
      expect(
        scopedFailures(
          await runSubscriptionReconciliation(db, { paypal: provider }, { now: () => now }),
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
        { now: () => now },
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
          await runSubscriptionReconciliation(db, { paypal: provider }, { now: () => now }),
        ),
      ).toEqual([])
    expect(cancelSubscription).toHaveBeenCalledTimes(1)
    expect(cancelSubscription).toHaveBeenCalledWith(sid, { atPeriodEnd: false })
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
        await runSubscriptionReconciliation(db, { paypal: provider }, { now: () => now }),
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
    await clearResolvedRefundContacts(db, now)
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
    const first = await runSubscriptionReconciliation(
      db,
      { paypal: provider },
      { now: () => now, cap: 1 },
    )
    expect(first.guard).toMatchObject({ processed: 1, capReached: true })
    expect(cancelSubscription.mock.calls.map(([subscriptionId]) => subscriptionId)).toEqual([
      second,
    ])
    await runSubscriptionReconciliation(db, { paypal: provider }, { now: () => now, cap: 1 })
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
    const result = await runCreditExpiration(db, now, { cap: 1 })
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
    expect(await clearResolvedRefundContacts(db, now, { retentionDays: 0 })).toEqual({
      cleared: 0,
      guard: { processed: 0, capReached: false, tripped: [{ reason: 'retention-too-short' }] },
    })
    const [oldest, older, corrupted] = rows.map((row) => row.id) as [string, string, string]
    const first = await clearResolvedRefundContacts(db, now, { cap: 1 })
    expect(first).toMatchObject({ cleared: 1, guard: { capReached: true } })
    expect(first.guard.tripped).toContainEqual(
      expect.objectContaining({ reason: 'rows-out-of-range' }),
    )
    expect(await contacts()).toMatchObject({
      [oldest]: null,
      [older]: 'private@example.test',
      [corrupted]: 'private@example.test',
    })
    await clearResolvedRefundContacts(db, now)
    expect(await contacts()).toMatchObject({ [older]: null, [corrupted]: 'private@example.test' })
  })
  it('invariant mismatch is audited and observable', async () => {
    await grant(db, { workspaceId: ws, source: 'admin', sourceRef: id(), amount: 10 })
    await db.insert(creditLedger).values({ workspaceId: ws, type: 'adjust', delta: 1 })
    const alert = vi.fn()
    const result = await runCreditReconciliation(db, { alert })
    expect(scopedFailures(result)).toHaveLength(1)
    expect(alert).toHaveBeenCalled()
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
})

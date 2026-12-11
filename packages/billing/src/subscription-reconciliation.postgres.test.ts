import {
  auditLog,
  billingCustomer,
  createDb,
  member,
  organization,
  plan,
  planPrice,
  setting,
  subscription,
  user,
} from '@saas/db'
import type { PaymentProviderId } from '@saas/db/schema'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PaymentProvider, SubscriptionSnapshot } from './provider.ts'
import { markRequestNotExecuted, markSubscriptionMissing } from './request-outcome.ts'
import {
  runSubscriptionReconciliation,
  type SubscriptionNotice,
  type SubscriptionReconciliationOptions,
} from './subscription-reconciliation.ts'

const testEnv = (globalThis as unknown as { process: { env: Record<string, string | undefined> } })
  .process.env
const url = testEnv.BILLING_TEST_DATABASE_URL
if (!url) throw new Error('Missing isolated billing test database')
const db = createDb({ connectionString: url })
const migrator = createDb({ connectionString: testEnv.MIGRATION_DATABASE_URL ?? '' })
const id = () => crypto.randomUUID()
const HOUR = 3_600_000
const DAY = 24 * HOUR

let planId: string
let prices: Record<'paypal' | 'stripe', string>
let stateKey: string
let users: string[]
let workspaces: string[]
let notices: SubscriptionNotice[]

beforeEach(async () => {
  planId = id()
  prices = { paypal: id(), stripe: id() }
  stateKey = `test.reconciliation.${id()}`
  users = []
  workspaces = []
  notices = []
  remote.clear()
  reads.length = 0
  cancels.length = 0
  await db.insert(plan).values({
    id: planId,
    key: planId,
    name: 'Reconcile',
    type: 'subscription',
    credits: 1,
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
  for (const provider of ['paypal', 'stripe'] as const)
    await db.insert(planPrice).values({
      id: prices[provider],
      planId,
      provider,
      providerPriceId: prices[provider],
      interval: 'month',
      amount: 1000,
      currency: 'USD',
    })
})
afterEach(async () => {
  await db.delete(subscription).where(inArray(subscription.workspaceId, workspaces))
  await db.delete(billingCustomer).where(inArray(billingCustomer.workspaceId, workspaces))
  await migrator.delete(auditLog).where(inArray(auditLog.workspaceId, workspaces))
  await db.delete(member).where(inArray(member.organizationId, workspaces))
  await db.delete(organization).where(inArray(organization.id, workspaces))
  await db.delete(user).where(inArray(user.id, users))
  await db.delete(planPrice).where(eq(planPrice.planId, planId))
  await db.delete(plan).where(eq(plan.id, planId))
  await db.delete(setting).where(eq(setting.key, stateKey))
})
afterAll(() => Promise.all([db.$client.end(), migrator.$client.end()]))

/** 假支付平台：remote 记每条订阅的远端状态与读取、取消时的特殊表现 */
type Behaviour = (call: { signal?: AbortSignal }) => Promise<void> | void
interface Remote {
  status: SubscriptionSnapshot['status']
  period?: { start: Date; end: Date }
  read?: Behaviour
  cancel?: Behaviour
}
const remote = new Map<string, Remote>()
const reads: string[] = []
const cancels: string[] = []
const TERMINAL: Partial<Record<SubscriptionSnapshot['status'], string>> = { canceled: 'CANCELLED' }
const provider = (name: 'paypal' | 'stripe') =>
  ({
    id: name,
    async getSubscription(subId: string, call: { signal?: AbortSignal } = {}) {
      reads.push(subId)
      const entry = remote.get(subId)
      if (!entry) throw new Error('Unexpected subscription')
      await entry.read?.(call)
      const raw = name === 'paypal' ? (TERMINAL[entry.status] ?? 'SUSPENDED') : entry.status
      return {
        providerSubscriptionId: subId,
        providerCustomerId: null,
        providerPriceId: prices[name],
        status: entry.status,
        remoteStatus: raw,
        currentPeriodStart: entry.period?.start ?? null,
        currentPeriodEnd: entry.period?.end ?? null,
        cancelAtPeriodEnd: false,
        canceledAt: entry.status === 'canceled' ? new Date() : null,
        trialEnd: null,
        pastDueSince: null,
        metadata: null,
        raw: { status: raw },
      } satisfies SubscriptionSnapshot
    },
    async cancelSubscription(subId: string, call: { signal?: AbortSignal }) {
      cancels.push(subId)
      const entry = remote.get(subId) as Remote
      await entry.cancel?.(call)
      entry.status = 'canceled'
    },
  }) as unknown as PaymentProvider
const providers = { paypal: provider('paypal'), stripe: provider('stripe') }

const hang: Behaviour = ({ signal }) =>
  new Promise((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason)))
const fail = (message: string): Behaviour => {
  return () => {
    throw new Error(message)
  }
}
const missing: Behaviour = () => {
  throw markSubscriptionMissing(new Error('not found'))
}

/** 每条订阅一个空间；testAccount 决定是否算真实用户 */
async function subscribe(
  input: {
    id?: string
    provider?: 'paypal' | 'stripe'
    testAccount?: boolean
    role?: string
    start?: Date | null
    end?: Date
    cancelAtPeriodEnd?: boolean
    claimedAt?: Date
    status?: 'active' | 'paused' | 'canceled'
    raw?: { status: string }
    remote?: Partial<Remote>
  } = {},
) {
  const subId = input.id ?? id()
  const workspaceId = id()
  const userId = id()
  users.push(userId)
  workspaces.push(workspaceId)
  await db.insert(user).values({
    id: userId,
    name: 'Reconcile',
    email: `${userId}@example.test`,
    testAccount: input.testAccount ?? false,
    ...(input.role && { role: input.role }),
  })
  await db.insert(organization).values({ id: workspaceId, name: 'Reconcile', slug: workspaceId })
  await db.insert(member).values({ id: id(), userId, organizationId: workspaceId, role: 'owner' })
  const name = input.provider ?? 'paypal'
  await db.insert(subscription).values({
    id: subId,
    workspaceId,
    planId,
    planPriceId: prices[name],
    provider: name,
    providerSubscriptionId: subId,
    status: input.status ?? 'active',
    cancelAtPeriodEnd: input.cancelAtPeriodEnd ?? false,
    currentPeriodStart: input.start === undefined ? new Date(Date.now() - 60 * DAY) : input.start,
    currentPeriodEnd: input.end ?? new Date(Date.now() + 20 * DAY),
    reconcileCancelRequestedAt: input.claimedAt ?? null,
    lastEventAt: new Date(Date.now() - 60 * DAY),
    raw: input.raw ?? {},
  })
  remote.set(subId, { status: 'paused', ...input.remote })
  return subId
}
/** 到期待取消的 PayPal 订阅；age 是到期多久了 */
const dueSubscription = (age: number, input: Parameters<typeof subscribe>[0] = {}) =>
  subscribe({
    end: new Date(Date.now() - age),
    cancelAtPeriodEnd: true,
    status: 'paused',
    ...input,
  })
const run = (options: SubscriptionReconciliationOptions = {}) =>
  runSubscriptionReconciliation(db, providers, {
    notify: async (notice) => {
      notices.push(notice)
      return true
    },
    timing: { callTimeoutMs: 60 },
    ...options,
    stateKey,
    workspaceIds: workspaces,
  })
const stored = async (subId: string) => {
  const [row] = await db.select().from(subscription).where(eq(subscription.id, subId))
  if (!row) throw new Error('Missing subscription')
  return row
}
const calls = () => ({ reads: reads.splice(0), cancels: cancels.splice(0) })
/** 把认领时间往前挪，模拟第二天 */
const nextDay = (subId: string) =>
  db
    .update(subscription)
    .set({ reconcileCancelRequestedAt: new Date(Date.now() - 2 * HOUR) })
    .where(
      and(eq(subscription.id, subId), sql`${subscription.reconcileCancelRequestedAt} is not null`),
    )
/** 每次远端调用走掉固定时间的单调时钟 */
const ticking = (perCall: number) => () => (reads.length + cancels.length) * perCall

describe('due cancellations are never sent twice', () => {
  it.each<[string, Behaviour]>([
    ['times out after being sent', hang],
    ['loses the connection', fail('fetch failed')],
    ['gets a server error', fail('PayPal HTTP request failed (500)')],
    ['gets 422', fail('PayPal HTTP request failed (422)')],
  ])('does not resend when the request %s, and asks for a manual check', async (_, cancel) => {
    const sub = await dueSubscription(3 * HOUR, { remote: { cancel } })
    const first = await run()
    expect(calls()).toEqual({ reads: [sub, sub], cancels: [sub] })
    expect(first.failures).toHaveLength(1)
    expect(first.incomplete).toBeUndefined()
    expect((await stored(sub)).reconcileCancelRequestedAt).not.toBeNull()
    await nextDay(sub)
    for (let day = 0; day < 2; day++) {
      notices.length = 0
      const later = await run()
      expect(calls()).toEqual({ reads: [sub], cancels: [] })
      expect(later.failures).toHaveLength(1)
      expect(notices).toEqual([
        {
          kind: 'cancel_unconfirmed',
          subscriptions: [{ subscriptionId: sub, workspaceId: workspaces[0] }],
        },
      ])
    }
    // 人在平台上取消后，只同步本地，不再告警
    remote.set(sub, { status: 'canceled' })
    notices.length = 0
    expect(await run()).toMatchObject({ processed: 1, failures: [] })
    expect(calls().cancels).toEqual([])
    expect(notices).toEqual([])
    expect((await stored(sub)).status).toBe('canceled')
  })

  it('accepts an unknown result that the provider did execute', async () => {
    const sub = await dueSubscription(HOUR)
    const entry = remote.get(sub) as Remote
    entry.cancel = () => {
      entry.status = 'canceled'
      throw new Error('fetch failed')
    }
    expect(await run()).toMatchObject({ processed: 1, failures: [] })
    expect((await stored(sub)).status).toBe('canceled')
  })

  it('records the attempt before sending, so a killed run and a concurrent run cannot send it again', async () => {
    const sub = await dueSubscription(3 * HOUR)
    let release = () => {}
    let sent = () => {}
    const sending = new Promise<void>((resolve) => {
      sent = resolve
    })
    ;(remote.get(sub) as Remote).cancel = async () => {
      // 进程在这里被杀时，库里已经有记录
      expect((await stored(sub)).reconcileCancelRequestedAt).not.toBeNull()
      sent()
      await new Promise<void>((resolve) => {
        release = resolve
      })
    }
    const killed = run({ timing: { callTimeoutMs: 20_000 } })
    await sending
    const other = await run()
    expect(cancels).toEqual([sub])
    expect(other.failures).toEqual([])
    release()
    await killed
    expect(cancels).toEqual([sub])
  })

  it('lets only one of two rounds that both read an open subscription send the cancellation', async () => {
    const sub = await dueSubscription(HOUR)
    let waiting = 0
    let open = () => {}
    const gate = new Promise<void>((resolve) => {
      open = resolve
    })
    ;(remote.get(sub) as Remote).read = async () => {
      if (++waiting === 2) open()
      await gate
    }
    const options = { timing: { callTimeoutMs: 20_000 } }
    const results = await Promise.all([run(options), run(options)])
    expect(cancels).toEqual([sub])
    expect(results.flatMap((result) => result.failures)).toEqual([])
    expect((await stored(sub)).status).toBe('canceled')
  })

  it('only reads the next day when the cancellation succeeded but reading it back failed', async () => {
    const sub = await dueSubscription(3 * HOUR)
    const entry = remote.get(sub) as Remote
    entry.read = ({ signal }) => (cancels.length ? hang({ ...(signal && { signal }) }) : undefined)
    expect((await run()).failures).toHaveLength(1)
    expect(calls().cancels).toEqual([sub])
    delete entry.read
    await nextDay(sub)
    expect(await run()).toMatchObject({ processed: 1, failures: [] })
    expect(calls()).toEqual({ reads: [sub], cancels: [] })
    expect((await stored(sub)).status).toBe('canceled')
  })

  it('retries when the request was definitely not executed', async () => {
    const sub = await dueSubscription(2 * HOUR)
    const later = await dueSubscription(HOUR)
    ;(remote.get(sub) as Remote).cancel = () => {
      throw markRequestNotExecuted(new Error('PayPal HTTP request failed (429)'))
    }
    expect((await run()).failures).toHaveLength(1)
    expect(calls().cancels).toEqual([sub, later])
    expect((await stored(sub)).reconcileCancelRequestedAt).toBeNull()
    delete (remote.get(sub) as Remote).cancel
    expect(await run()).toMatchObject({ processed: 1, failures: [] })
    expect(calls().cancels).toEqual([sub])
    expect((await stored(sub)).status).toBe('canceled')
  })

  it('does not let a record from an earlier period block the next one', async () => {
    const sub = await dueSubscription(40 * DAY, { remote: { cancel: fail('fetch failed') } })
    await run()
    calls()
    // 认领之后平台又收了款、进入新账期，新账期也已到期
    await db
      .update(subscription)
      .set({
        reconcileCancelRequestedAt: new Date(Date.now() - 39 * DAY),
        currentPeriodStart: new Date(Date.now() - 31 * DAY),
        currentPeriodEnd: new Date(Date.now() - HOUR),
      })
      .where(eq(subscription.id, sub))
    remote.set(sub, { status: 'paused' })
    expect(await run()).toMatchObject({ processed: 1, failures: [] })
    expect(calls().cancels).toEqual([sub])
  })

  it.each([
    ['earlier', -2 * DAY],
    ['later but already over', -HOUR],
    ['later, into the future', 5 * DAY],
  ])('does not resend when a sync moves the period end %s without a new period', async (_, end) => {
    const sub = await dueSubscription(DAY, { remote: { cancel: fail('fetch failed') } })
    await run()
    expect(calls().cancels).toEqual([sub])
    await nextDay(sub)
    const alert = {
      kind: 'cancel_unconfirmed',
      subscriptions: [{ subscriptionId: sub, workspaceId: workspaces[0] }],
    }
    // 平台快照带来改动后的结束时间，付款时间没变
    const start = (await stored(sub)).currentPeriodStart as Date
    remote.set(sub, { status: 'paused', period: { start, end: new Date(Date.now() + end) } })
    // 没有新付款时同步不改结束时间；其他来源（人工修数据等）直接写库
    await db
      .update(subscription)
      .set({ currentPeriodEnd: new Date(Date.now() + end) })
      .where(eq(subscription.id, sub))
    for (let day = 0; day < 2; day++) {
      notices.length = 0
      expect((await run()).failures).toHaveLength(1)
      expect(calls()).toEqual({ reads: [sub], cancels: [] })
      expect(notices).toEqual([alert])
    }
    // 改到将来的那个时间也过了，仍然不重发
    await db
      .update(subscription)
      .set({ currentPeriodEnd: new Date(Date.now() - 1000) })
      .where(eq(subscription.id, sub))
    delete (remote.get(sub) as Remote).period
    await run()
    expect(calls().cancels).toEqual([])
  })

  it('does not cancel when the user resumes between the read and the cancellation', async () => {
    const sub = await dueSubscription(HOUR)
    ;(remote.get(sub) as Remote).read = async () => {
      await db
        .update(subscription)
        .set({ cancelAtPeriodEnd: false, status: 'active' })
        .where(eq(subscription.id, sub))
    }
    expect((await run()).failures).toEqual([])
    expect(cancels).toEqual([])
    expect((await stored(sub)).status).toBe('active')
  })
})

describe('a period the provider has already renewed', () => {
  const start = new Date(Date.now() - HOUR / 2)
  const future = new Date(Date.now() + 30 * DAY)

  it('only syncs when the provider charged again and started a new period', async () => {
    const sub = await dueSubscription(HOUR, {
      remote: { status: 'active', period: { start, end: future } },
    })
    expect(await run()).toMatchObject({ processed: 1, failures: [] })
    expect(calls()).toEqual({ reads: [sub], cancels: [] })
    expect(await stored(sub)).toMatchObject({
      currentPeriodStart: start,
      currentPeriodEnd: future,
      reconcileCancelRequestedAt: null,
    })
  })

  it('still cancels when only the next billing date moved and nothing was charged', async () => {
    const sub = await dueSubscription(HOUR)
    const { currentPeriodStart } = await stored(sub)
    const entry = remote.get(sub) as Remote
    entry.period = { start: currentPeriodStart as Date, end: future }
    expect(await run()).toMatchObject({ processed: 1, failures: [] })
    expect(calls().cancels).toEqual([sub])
  })

  it.each([
    ['exactly at', 0],
    ['after', HOUR / 2],
  ])(
    'only syncs when the local start is unknown and the payment came %s the local end',
    async (_, delay) => {
      const end = new Date(Date.now() - HOUR)
      const paidAt = new Date(end.getTime() + delay)
      const sub = await dueSubscription(HOUR, {
        start: null,
        end,
        remote: { status: 'active', period: { start: paidAt, end: future } },
      })
      expect(await run()).toMatchObject({ processed: 1, failures: [] })
      expect(calls()).toEqual({ reads: [sub], cancels: [] })
      expect(await stored(sub)).toMatchObject({
        currentPeriodStart: paidAt,
        currentPeriodEnd: future,
      })
    },
  )

  it('still cancels when the local start is unknown and the last payment is the old one', async () => {
    const sub = await dueSubscription(HOUR, { start: null })
    const paidAt = new Date(Date.now() - 30 * DAY)
    ;(remote.get(sub) as Remote).period = { start: paidAt, end: future }
    await run()
    expect(calls().cancels).toEqual([sub])
  })

  it('does not take the last payment for a new one when the local start is the subscription start', async () => {
    // 付款通知写入的账期开始是订阅开始或上一期结束，比平台的付款时间早几分钟到几小时
    const contractStart = new Date(Date.now() - 30 * DAY)
    const sub = await dueSubscription(HOUR, { start: contractStart })
    ;(remote.get(sub) as Remote).period = {
      start: new Date(contractStart.getTime() + 3 * 60_000),
      end: future,
    }
    await run()
    expect(calls().cancels).toEqual([sub])
  })

  it('keeps the paid period end while an unpaid next billing date keeps moving, then cancels on time', async () => {
    const end = new Date(Date.now() + HOUR)
    const sub = await dueSubscription(0, { end })
    const { currentPeriodStart } = await stored(sub)
    for (const days of [30, 60]) {
      ;(remote.get(sub) as Remote).period = {
        start: currentPeriodStart as Date,
        end: new Date(Date.now() + days * DAY),
      }
      await run()
      expect(calls().cancels).toEqual([])
      expect(await stored(sub)).toMatchObject({
        currentPeriodStart,
        currentPeriodEnd: end,
        status: 'canceled',
        raw: { status: 'SUSPENDED' },
      })
    }
    await db
      .update(subscription)
      .set({ currentPeriodEnd: new Date(Date.now() - 1000) })
      .where(eq(subscription.id, sub))
    await run()
    expect(calls().cancels).toEqual([sub])
  })

  it('cancels the next day when the limit was used up and the unpaid next billing date moved', async () => {
    const first = await dueSubscription(2 * HOUR)
    const second = await dueSubscription(HOUR)
    const { currentPeriodStart, currentPeriodEnd } = await stored(second)
    ;(remote.get(second) as Remote).period = { start: currentPeriodStart as Date, end: future }
    await run({ cap: 1 })
    expect(calls().cancels).toEqual([first])
    expect(await stored(second)).toMatchObject({ currentPeriodStart, currentPeriodEnd })
    await run({ cap: 1 })
    expect(calls().cancels).toEqual([second])
  })

  it.each(['currentPeriodStart', 'currentPeriodEnd'] as const)(
    'does not cancel when a payment changes %s between the read and the cancellation',
    async (column) => {
      const sub = await dueSubscription(2 * HOUR)
      ;(remote.get(sub) as Remote).read = async () => {
        // 仍是已到期的时间：只靠「已到期」挡不住
        await db
          .update(subscription)
          .set({ [column]: start })
          .where(eq(subscription.id, sub))
      }
      expect((await run()).failures).toEqual([])
      expect(calls().cancels).toEqual([])
      expect((await stored(sub)).reconcileCancelRequestedAt).toBeNull()
    },
  )
})

describe('a round that has been taken over', () => {
  it('sends no cancellation and does not overwrite the position of the new round', async () => {
    const sub = await dueSubscription(HOUR)
    const saved = { afterId: id(), deferred: [], testMissing: 7 }
    ;(remote.get(sub) as Remote).read = async () => {
      // 读取期间租约过期，新一轮接管并保存了自己的位置
      await db.insert(setting).values({ key: stateKey, value: saved })
    }
    const onProgress = vi.fn(async () => {
      throw new Error('taken over')
    })
    const alert = vi.fn()
    await expect(run({ onProgress, alert })).rejects.toThrow('taken over')
    expect(calls()).toEqual({ reads: [sub], cancels: [] })
    expect((await stored(sub)).reconcileCancelRequestedAt).toBeNull()
    expect(alert).not.toHaveBeenCalled()
    const [row] = await db.select().from(setting).where(eq(setting.key, stateKey))
    expect(row?.value).toEqual(saved)
  })

  it('checks again before saving the final position', async () => {
    await subscribe()
    const onProgress = vi.fn(async () => {
      throw new Error('taken over')
    })
    await expect(run({ onProgress })).rejects.toThrow('taken over')
    expect(await db.select().from(setting).where(eq(setting.key, stateKey))).toEqual([])
  })
})

describe('order and time budget', () => {
  it('rotates cancellations that keep timing out, so one that recovers is reached', async () => {
    const subs = []
    for (let i = 0; i < 5; i++)
      subs.push(await dueSubscription((9 - i) * HOUR, { remote: { read: hang } }))
    await run()
    calls()
    const last = subs[4] as string
    remote.set(last, { status: 'paused' })
    // 每轮只够处理两条
    const round = async () => {
      await run({ timing: { callTimeoutMs: 60, budgetMs: 15_000, monotonic: ticking(10_000) } })
      return calls()
    }
    expect((await round()).reads).toEqual(subs.slice(0, 2))
    expect((await round()).reads).toEqual(subs.slice(2, 4))
    await run()
    expect(calls()).toEqual({
      reads: [last, last, ...subs.slice(0, 4)],
      cancels: [last],
    })
  })

  it('does not let cancellations that are always refused use up the limit every day', async () => {
    const refused = () => {
      throw markRequestNotExecuted(new Error('PayPal HTTP request failed (403)'))
    }
    const bad = []
    for (let i = 0; i < 2; i++)
      bad.push(await dueSubscription((9 - i) * HOUR, { remote: { cancel: refused } }))
    const healthy = [await dueSubscription(3 * HOUR), await dueSubscription(2 * HOUR)]
    await run({ cap: 2 })
    expect(calls().cancels).toEqual(bad)
    await run({ cap: 2 })
    expect(calls().cancels).toEqual(healthy)
    await run({ cap: 1 })
    expect(calls().cancels).toEqual([bad[0]])
    // 名额用完没轮到的留在原来的位置：仍排在没失败过的后面、刚又失败的前面
    const fresh = await dueSubscription(HOUR)
    await run({ cap: 2 })
    expect(calls().cancels).toEqual([fresh, bad[1]])
  })

  it('checks unconfirmed cancellations before those that failed last time', async () => {
    const failing = await dueSubscription(9 * HOUR, { remote: { read: hang } })
    await run()
    calls()
    const open = await dueSubscription(5 * HOUR, { claimedAt: new Date(Date.now() - 2 * HOUR) })
    const fresh = await dueSubscription(HOUR)
    await run()
    expect(calls().reads).toEqual([fresh, fresh, open, failing])
  })

  it('reaches a recovered cancellation even when many unconfirmed ones keep timing out', async () => {
    const recovered = await dueSubscription(HOUR, { remote: { read: hang } })
    await run()
    calls()
    for (let i = 0; i < 24; i++)
      await dueSubscription((50 - i) * HOUR, {
        claimedAt: new Date(Date.now() - 2 * HOUR),
        remote: { read: hang },
      })
    remote.set(recovered, { status: 'paused' })
    // 每条占 20 秒、整段 8 分钟：24 条就用完一轮
    const round = async () => {
      await run({
        timing: { callTimeoutMs: 60, budgetMs: 480_000, monotonic: ticking(20_000) },
      })
      return calls()
    }
    expect((await round()).reads).toHaveLength(24)
    const second = await round()
    expect(second.cancels).toEqual([recovered])
    expect(second.reads.slice(0, 2)).toEqual([recovered, recovered])
  }, 20_000)

  it('counts the round as unfinished when there was no time to verify the last cancellation', async () => {
    const sub = await dueSubscription(HOUR, {
      remote: { cancel: fail('PayPal HTTP request failed (500)') },
    })
    const result = await run({
      timing: { callTimeoutMs: 60, budgetMs: 20_500, monotonic: ticking(10_000) },
    })
    expect(calls()).toEqual({ reads: [sub], cancels: [sub] })
    expect(result).toMatchObject({ incomplete: true, failures: [{ targetId: sub }] })
    expect((await stored(sub)).reconcileCancelRequestedAt).not.toBeNull()
  })

  it('handles due cancellations earliest first and puts those that timed out last time behind', async () => {
    // 编号顺序与到期顺序相反，确认不按编号
    const stuck = await dueSubscription(5 * HOUR, {
      id: `f${id().slice(1)}`,
      remote: { read: hang },
    })
    const middle = await dueSubscription(3 * HOUR, { id: `8${id().slice(1)}` })
    await run({ cap: 1 })
    expect(calls()).toEqual({ reads: [stuck, middle, middle], cancels: [middle] })
    // 之后出现一条更早到期的，以及一条较晚的；都排在上轮超时的前面
    const late = await dueSubscription(HOUR, { id: `0${id().slice(1)}` })
    const earlier = await dueSubscription(9 * HOUR, { id: `e${id().slice(1)}` })
    const result = await run()
    expect(calls()).toEqual({
      reads: [earlier, earlier, late, late, stuck],
      cancels: [earlier, late],
    })
    expect(result.failures).toHaveLength(1)
    // 恢复后照常取消
    remote.set(stuck, { status: 'paused' })
    await run()
    expect(calls().cancels).toEqual([stuck])
  })

  it('does not let a saved position skip due cancellations', async () => {
    const ids = Array.from({ length: 3 }, id).sort()
    for (const each of ids) await subscribe({ id: each })
    const timing = { callTimeoutMs: 60, budgetMs: 15_000, monotonic: ticking(10_000) }
    expect(await run({ timing })).toMatchObject({ incomplete: true, processed: 2, remaining: 1 })
    calls()
    const due = await dueSubscription(HOUR, { id: `0${id().slice(1)}` })
    await run()
    expect(calls().reads).toEqual([due, due, ids[2], ids[0], ids[1]])
  })

  it('resumes after the last handled subscription and wraps around', async () => {
    const ids = Array.from({ length: 5 }, id).sort()
    for (const each of ids) await subscribe({ id: each })
    const round = () => {
      calls()
      return run({
        timing: { callTimeoutMs: 60, budgetMs: 15_000, monotonic: ticking(10_000) },
      })
    }
    expect(await round()).toMatchObject({ processed: 2, incomplete: true, remaining: 3 })
    expect(calls().reads).toEqual(ids.slice(0, 2))
    await round()
    expect(calls().reads).toEqual(ids.slice(2, 4))
    await round()
    expect(calls().reads).toEqual([ids[4], ids[0]])
    const whole = await run()
    expect(whole.incomplete).toBeUndefined()
    expect(calls().reads).toEqual([...ids.slice(1), ids[0]])
  })

  it('does not let one subscription that always times out block the others', async () => {
    const ids = Array.from({ length: 3 }, id).sort()
    for (const each of ids) await subscribe({ id: each })
    ;(remote.get(ids[0] as string) as Remote).read = hang
    for (let round = 0; round < 2; round++) {
      const result = await run()
      expect(result).toMatchObject({ processed: 2, failures: [{ targetId: ids[0] }] })
      expect(calls().reads).toEqual(ids)
    }
  })

  it('does not start a cancellation without enough time left, and leaves no record', async () => {
    const sub = await dueSubscription(HOUR)
    const result = await run({
      timing: { callTimeoutMs: 60, budgetMs: 10_500, monotonic: ticking(10_000) },
    })
    expect(result).toMatchObject({ incomplete: true, remaining: 1, failures: [] })
    expect(calls()).toEqual({ reads: [sub], cancels: [] })
    expect((await stored(sub)).reconcileCancelRequestedAt).toBeNull()
  })

  it('shortens the last call to the remaining time and aborts it without blaming the subscription', async () => {
    const [head, tail] = [id(), id()].sort() as [string, string]
    await subscribe({ id: head })
    let aborted = false
    await subscribe({
      id: tail,
      remote: {
        read: ({ signal }) =>
          new Promise((_, reject) =>
            signal?.addEventListener('abort', () => {
              aborted = true
              reject(signal.reason)
            }),
          ),
      },
    })
    const result = await run({
      timing: { callTimeoutMs: 20_000, budgetMs: 11_020, monotonic: ticking(10_000) },
    })
    expect(aborted).toBe(true)
    expect(result).toMatchObject({ processed: 1, failures: [], incomplete: true, remaining: 1 })
    calls()
    remote.set(tail, { status: 'paused' })
    await run()
    expect(calls().reads).toEqual([tail, head])
  })

  it('stops at once, without saving a position, when the run has been taken over', async () => {
    const ids = Array.from({ length: 3 }, id).sort()
    for (const each of ids) await subscribe({ id: each })
    const onProgress = vi.fn(async () => {
      throw new Error('taken over')
    })
    await expect(
      run({ onProgress, timing: { callTimeoutMs: 60, monotonic: ticking(40_000) } }),
    ).rejects.toThrow('taken over')
    expect(calls().reads).toEqual([ids[0]])
    expect(await db.select().from(setting).where(eq(setting.key, stateKey))).toEqual([])
  })

  it('no longer reads subscriptions that ended both locally and at the provider', async () => {
    const past = new Date(Date.now() - DAY)
    const ended = { cancelAtPeriodEnd: true, status: 'canceled', end: past } as const
    await subscribe({ ...ended, raw: { status: 'CANCELLED' } })
    await subscribe({ ...ended, provider: 'stripe', raw: { status: 'canceled' } })
    // 本地已终止、最近一次平台快照不是终止的，仍然要读，直到同步成终止
    const unsynced = await subscribe({ ...ended, raw: { status: 'SUSPENDED' } })
    const stripe = await subscribe({ ...ended, provider: 'stripe', raw: { status: 'active' } })
    remote.set(unsynced, { status: 'canceled' })
    remote.set(stripe, { status: 'canceled' })
    await run()
    expect(calls()).toEqual({ reads: [unsynced, stripe], cancels: [] })
    await run()
    expect(calls().reads).toEqual([])
  })
})

describe('subscriptions the provider cannot find', () => {
  const testMissing = (count: number) => ({ kind: 'test_missing', count })

  it('reports test and admin accounts once as a count, and again only when the count changes', async () => {
    const subs = []
    for (let i = 0; i < 6; i++)
      subs.push(
        await subscribe({
          ...(i < 5 ? { testAccount: true } : { role: 'admin' }),
          remote: { read: missing },
        }),
      )
    const before = await stored(subs[0] as string)
    expect(await run()).toMatchObject({ failures: [] })
    expect(notices.splice(0)).toEqual([testMissing(6)])
    await run()
    expect(notices.splice(0)).toEqual([])
    // 本地状态不变，只记首次查不到的时间
    const after = await stored(subs[0] as string)
    expect(after.remoteMissingAt).not.toBeNull()
    expect({ ...after, remoteMissingAt: null, updatedAt: null }).toEqual({
      ...before,
      updatedAt: null,
    })
    const [back, ...others] = subs as [string, ...string[]]
    remote.set(back, { status: 'paused' })
    await run()
    expect(notices.splice(0)).toEqual([testMissing(5)])
    expect((await stored(back)).remoteMissingAt).toBeNull()
    // 处理掉（标成已过期）之后归零也报
    await db.update(subscription).set({ status: 'expired' }).where(inArray(subscription.id, others))
    await run()
    await run()
    expect(notices.splice(0)).toEqual([testMissing(0)])
  })

  it('does not compare the count before a full circle, which may take several rounds', async () => {
    for (let i = 0; i < 3; i++) await subscribe({ testAccount: true, remote: { read: missing } })
    const round = () => {
      calls()
      return run({
        timing: { callTimeoutMs: 60, budgetMs: 15_000, monotonic: ticking(10_000) },
      })
    }
    expect(await round()).toMatchObject({ incomplete: true })
    expect(notices).toEqual([])
    await round()
    expect(notices).toEqual([testMissing(3)])
  })

  it('reports the count again when the alert could not be queued', async () => {
    await subscribe({ testAccount: true, remote: { read: missing } })
    const notify = vi.fn(async () => false)
    await run({ notify })
    await run({ notify })
    expect(notify).toHaveBeenCalledTimes(2)
    await run()
    await run()
    expect(notices).toEqual([testMissing(1)])
  })

  it('reports real users every day until resolved, without changing the local subscription', async () => {
    const sub = await subscribe({ remote: { read: missing } })
    const found = await subscribe({ provider: 'stripe', remote: { status: 'active' } })
    const alert = vi.fn()
    for (let day = 0; day < 2; day++) {
      const result = await run({ alert })
      expect(result).toMatchObject({ processed: 1, failures: [{ targetId: sub }] })
      expect(notices.splice(0)).toEqual([
        { kind: 'missing', subscriptions: [{ subscriptionId: sub, workspaceId: workspaces[0] }] },
      ])
    }
    expect((await stored(sub)).status).toBe('active')
    expect((await stored(found)).remoteMissingAt).toBeNull()
    // 专门的告警已经说明，不再另发一条普通对账失败
    expect(alert).not.toHaveBeenCalled()
  })

  it('still reports a real user when the round stops before reaching the subscription again', async () => {
    const [first, last] = [id(), id()].sort() as [string, string]
    await subscribe({ id: first })
    await subscribe({ id: last, remote: { read: missing } })
    await run()
    notices.length = 0
    calls()
    await run({ timing: { callTimeoutMs: 60, budgetMs: 5_000, monotonic: ticking(10_000) } })
    expect(calls().reads).toEqual([first])
    expect(notices).toMatchObject([{ kind: 'missing', subscriptions: [{ subscriptionId: last }] }])
  })

  it('reports one possible key or account mix-up instead of every subscription', async () => {
    for (let i = 0; i < 5; i++) await subscribe({ remote: { read: missing } })
    await subscribe({ testAccount: true, remote: { read: missing } })
    for (let i = 0; i < 6; i++) await subscribe()
    const other = await subscribe({ provider: 'stripe', remote: { read: missing } })
    await run()
    const mismatch = {
      kind: 'provider_mismatch',
      provider: 'paypal' as PaymentProviderId,
      count: 6,
    }
    // 另一个平台的照常逐条报；这一轮测试账号的数字不可信，不比较
    expect(notices.splice(0)).toEqual([
      mismatch,
      { kind: 'missing', subscriptions: [expect.objectContaining({ subscriptionId: other })] },
    ])
    // 查得到的多于一半就不是配错
    await subscribe()
    await run()
    expect(notices.map((notice) => notice.kind)).toEqual(['missing', 'test_missing'])
  })

  it('judges a mix-up only by what the provider answered in this round', async () => {
    const subs = []
    for (let i = 0; i < 5; i++) subs.push(await subscribe({ remote: { read: missing } }))
    for (let i = 0; i < 6; i++) await subscribe()
    await run()
    notices.length = 0
    // 以前查不到的五条这一轮都是权限错误，只有一条测试账号的明确回答
    for (const each of remote.values()) each.read = fail('PayPal HTTP request failed (401)')
    await subscribe({ testAccount: true, remote: { read: missing } })
    await run()
    expect(notices[0]).toMatchObject({ kind: 'missing', subscriptions: { length: 5 } })
    expect(notices.map((notice) => notice.kind)).toEqual(['missing', 'test_missing'])
    // 总数也只算本轮：六条真实用户明确查不到，没回答的不算
    notices.length = 0
    for (let i = 0; i < 6; i++) await subscribe({ remote: { read: missing } })
    for (const each of subs.slice(0, 2)) remote.set(each, { status: 'paused', read: missing })
    await run()
    expect(notices[0]).toEqual({ kind: 'provider_mismatch', provider: 'paypal', count: 9 })
  })

  it('needs at least five real users before suspecting the configuration', async () => {
    for (let i = 0; i < 4; i++) await subscribe({ remote: { read: missing } })
    for (let i = 0; i < 4; i++) await subscribe({ testAccount: true, remote: { read: missing } })
    await run()
    expect(notices.map((notice) => notice.kind)).toEqual(['missing', 'test_missing'])
  })

  it('treats any other provider error as an ordinary failure', async () => {
    const sub = await subscribe({ remote: { read: fail('PayPal HTTP request failed (403)') } })
    const alert = vi.fn()
    expect(await run({ alert })).toMatchObject({ failures: [{ targetId: sub }] })
    expect(alert).toHaveBeenCalledTimes(1)
    expect(notices).toEqual([])
    expect((await stored(sub)).remoteMissingAt).toBeNull()
  })
})

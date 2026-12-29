import { env } from 'cloudflare:workers'
import { createDb, plan, planPrice } from '@saas/db'
import { DEFAULT_FREE_FEATURES } from '@saas/entitlements'
import type { KeyValueStore } from '@saas/platform'
import { newId } from '@saas/shared'
import { eq, sql } from 'drizzle-orm'
import { describe, expect, it, vi } from 'vitest'
import {
  CATALOG_REFRESH_MS,
  createPricingCache,
  type PricingCacheEntry,
} from '../src/features/marketing/pricing-cache.server.ts'
import {
  PRICING_READ_TIMEOUT_MS,
  readPricingCatalog,
} from '../src/features/marketing/pricing-read.ts'
import { adminCache } from './admin-test-resources.ts'

describe('公开套餐数据库读取', () => {
  it('读取 plan / plan_price，排除失效套餐和价格，缓存到期反映实际价格变更', async () => {
    const db = createDb(env.HYPERDRIVE)
    const refusedDb = createDb(env.HYPERDRIVE_REFUSED)
    const planId = newId()
    const priceId = newId()
    const inactivePlanId = newId()
    try {
      await db.insert(plan).values([
        {
          id: planId,
          key: `pricing-test-${planId}`,
          name: 'Pricing test',
          type: 'subscription',
          credits: 1234,
          features: DEFAULT_FREE_FEATURES,
        },
        {
          id: inactivePlanId,
          key: `pricing-test-${inactivePlanId}`,
          name: 'Hidden plan',
          type: 'subscription',
          credits: 0,
          features: DEFAULT_FREE_FEATURES,
          active: false,
        },
      ])
      await db.insert(planPrice).values([
        {
          id: priceId,
          planId,
          provider: 'stripe',
          providerPriceId: `price_${priceId}`,
          interval: 'month',
          amount: 1900,
          currency: 'USD',
        },
        {
          planId,
          provider: 'stripe',
          providerPriceId: `old_${priceId}`,
          interval: 'month',
          amount: 900,
          currency: 'USD',
          active: false,
        },
        {
          planId: inactivePlanId,
          provider: 'stripe',
          providerPriceId: `hidden_${priceId}`,
          interval: 'month',
          amount: 500,
          currency: 'USD',
        },
      ])
      const snapshot = await readPricingCatalog(db)
      expect(snapshot.plans.find((p) => p.id === planId)?.credits).toBe(1234)
      expect(snapshot.plans.some((p) => p.id === inactivePlanId)).toBe(false)
      expect(snapshot.prices.filter((p) => p.planId === planId)).toMatchObject([
        { id: priceId, amount: 1900 },
      ])
      expect(snapshot.prices.some((p) => p.planId === inactivePlanId)).toBe(false)
      let now = 1000
      const cached = createPricingCache(() => now)
      const tasks: Promise<unknown>[] = []
      const runtime = {
        cache: adminCache,
        db,
        background: { waitUntil: (task: Promise<unknown>) => tasks.push(task) },
      }
      const amount = async () =>
        (await cached.read(runtime, snapshot)).prices.find((p) => p.id === priceId)?.amount
      expect(await amount()).toBe(1900)
      await Promise.all(tasks)
      await db.update(planPrice).set({ amount: 2900 }).where(eq(planPrice.id, priceId))
      now += CATALOG_REFRESH_MS
      expect(await amount()).toBe(1900)
      await Promise.all(tasks)
      expect(await amount()).toBe(2900)
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      now += CATALOG_REFRESH_MS
      runtime.db = refusedDb
      expect(await amount()).toBe(2900)
      await Promise.all(tasks)
      expect(await amount()).toBe(2900)
      warn.mockRestore()
    } finally {
      await db.delete(planPrice).where(eq(planPrice.planId, planId))
      await db.delete(planPrice).where(eq(planPrice.planId, inactivePlanId))
      await db.delete(plan).where(eq(plan.id, planId))
      await db.delete(plan).where(eq(plan.id, inactivePlanId))
      await db.$client.end()
      await refusedDb.$client.end()
    }
  })

  it('读库开始时间在拿到连接、开启事务后记：先发起、后拿到连接的读取（冷连接握手、热连接排队）看到新数据时仍写入', async () => {
    const db = createDb(env.HYPERDRIVE)
    // 只有一个连接的池：被占用时后来的读取排队等连接（热连接乱序）
    const single = createDb(env.HYPERDRIVE, { max: 1 })
    const planId = newId()
    let value: string | null = null
    const cache = {
      get: async () => (value === null ? null : JSON.parse(value)),
      put: async (_key: string, next: string) => {
        value = next
      },
      delete: async () => {},
    } as unknown as KeyValueStore
    const sharedCredits = () =>
      value === null
        ? undefined
        : (JSON.parse(value) as PricingCacheEntry).catalog.plans.find((p) => p.id === planId)
            ?.credits
    const setCredits = (credits: number) =>
      db.update(plan).set({ credits }).where(eq(plan.id, planId))
    try {
      await db.insert(plan).values({
        id: planId,
        key: `pricing-order-${planId}`,
        name: 'Pricing order',
        type: 'subscription',
        credits: 50,
        features: DEFAULT_FREE_FEATURES,
      })
      let now = 100_000
      // 冷连接：读取先发起，等握手（这里用闸门代替）完成后才开启事务
      let openHandshake!: () => void
      const handshake = new Promise<void>((resolve) => {
        openHandshake = resolve
      })
      const cold = createPricingCache(() => now).refresh(cache, async (started) => {
        await handshake
        return readPricingCatalog(db, started)
      })
      now += 300
      await createPricingCache(() => now).refresh(cache, (started) =>
        readPricingCatalog(db, started),
      )
      expect(sharedCredits()).toBe(50)
      await setCredits(51)
      now += 300
      openHandshake()
      await cold
      expect(sharedCredits()).toBe(51)

      // 热连接排队：唯一的连接被占着，读取先发起、排队，拿到连接后才开启事务
      let release!: () => void
      const held = new Promise<void>((resolve) => {
        release = resolve
      })
      let occupied!: () => void
      const busy = new Promise<void>((resolve) => {
        occupied = resolve
      })
      const blocker = single.transaction(async (tx) => {
        await tx.execute(sql`select 1`)
        occupied()
        await held
      })
      await busy
      now += 300
      const queued = createPricingCache(() => now).refresh(cache, (started) =>
        readPricingCatalog(single, started),
      )
      now += 300
      await createPricingCache(() => now).refresh(cache, (started) =>
        readPricingCatalog(db, started),
      )
      expect(sharedCredits()).toBe(51)
      await setCredits(52)
      now += 300
      release()
      await blocker
      await queued
      expect(sharedCredits()).toBe(52)
    } finally {
      await db.delete(plan).where(eq(plan.id, planId))
      await db.$client.end()
      await single.$client.end()
    }
  })

  it('等锁到截止时间：查询由数据库真正结束，不再占着连接，同一个连接接着可用', {
    timeout: 4 * PRICING_READ_TIMEOUT_MS,
  }, async () => {
    const locker = createDb(env.HYPERDRIVE, { max: 1 })
    // 只有一个连接：读取若没有真正结束，下一条查询就排不上
    const single = createDb(env.HYPERDRIVE, { max: 1 })
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    try {
      const [before] = await single.execute<{ pid: number }>(
        sql`select pg_backend_pid()::int as pid`,
      )
      let locked!: () => void
      const ready = new Promise<void>((resolve) => {
        locked = resolve
      })
      const blocker = locker.transaction(async (tx) => {
        await tx.execute(sql`lock table plan in access exclusive mode`)
        locked()
        await held
      })
      await ready
      const started = performance.now()
      await expect(readPricingCatalog(single)).rejects.toThrow()
      expect(performance.now() - started).toBeLessThan(PRICING_READ_TIMEOUT_MS + 1000)
      // 锁还没放开：连接已经空出来，会话还是原来那个，时限也没留在连接上
      const [after] = await single.execute<{ pid: number; statement: string; lock: string }>(
        sql`select pg_backend_pid()::int as pid, current_setting('statement_timeout') as statement,
            current_setting('lock_timeout') as lock`,
      )
      expect(after).toEqual({ pid: before?.pid, statement: '0', lock: '0' })
      release()
      await blocker
      expect((await readPricingCatalog(single)).plans).toBeInstanceOf(Array)
    } finally {
      release()
      await locker.$client.end()
      await single.$client.end()
    }
  })
})

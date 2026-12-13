import { env } from 'cloudflare:workers'
import { createDb, plan, planPrice } from '@saas/db'
import { DEFAULT_FREE_FEATURES } from '@saas/entitlements'
import { newId } from '@saas/shared'
import { eq, sql } from 'drizzle-orm'
import { describe, expect, it, vi } from 'vitest'
import {
  compareCatalogVersions,
  createPricingCache,
} from '../src/features/marketing/pricing-cache.server.ts'
import { readPricingCatalog } from '../src/features/marketing/pricing-read.ts'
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
      const { catalog: snapshot, version } = await readPricingCatalog(db)
      // 版本与数据出自同一快照；写入之后再读，版本严格变大（直接 SQL 写入同样推进）
      await db.execute(sql`update plan set credits = credits where id = ${planId}`)
      const after = await readPricingCatalog(db)
      expect(compareCatalogVersions(after.version, version)).toBeGreaterThan(0)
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
      now += 300_000
      expect(await amount()).toBe(1900)
      await Promise.all(tasks)
      expect(await amount()).toBe(2900)
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      now += 300_000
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
})

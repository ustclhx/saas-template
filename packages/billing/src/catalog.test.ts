import { type Database, plan, planPrice } from '@saas/db'
import { DEFAULT_FREE_FEATURES } from '@saas/entitlements'
import { SQL } from 'drizzle-orm'
import { describe, expect, it, vi } from 'vitest'
import {
  CatalogTermsChangedError,
  catalogTermsProblems,
  EXAMPLE_CATALOG,
  seedCatalog,
  syncCatalog,
} from './catalog.ts'
import {
  CatalogMappingConflictError,
  CatalogSyncStepError,
  type PaymentProvider,
  type PlanSyncInput,
} from './provider.ts'

vi.mock('drizzle-orm', async (original) => ({
  ...(await original<typeof import('drizzle-orm')>()),
  eq: (column: { name: string }, value: unknown) => (row: Record<string, unknown>) =>
    row[column.name.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase())] === value,
  isNull: (column: { name: string }) => (row: Record<string, unknown>) => row[column.name] === null,
  and:
    (...filters: ((row: Record<string, unknown>) => boolean)[]) =>
    (row: Record<string, unknown>) =>
      filters.every((filter) => filter(row)),
}))

type Row = Record<string, unknown>
function memoryDb() {
  const plans: Row[] = []
  const prices: Row[] = []
  let inTransaction = false
  const rows = (table: unknown) => (table === plan ? plans : prices)
  const api = {
    async transaction(fn: (tx: unknown) => Promise<void>) {
      inTransaction = true
      try {
        await fn(api)
      } finally {
        inTransaction = false
      }
    },
    insert(table: unknown) {
      return {
        values(value: Row) {
          if (table === planPrice) {
            prices.push({ ...value })
            return Promise.resolve()
          }
          return {
            onConflictDoUpdate({ set }: { set: Row }) {
              return {
                async returning() {
                  let row = plans.find((p) => p.key === value.key)
                  if (row) {
                    // SQL 合并的实际行为由 catalog.postgres.test.ts 验证；这里只模拟 upsert。
                    const features =
                      set.features instanceof SQL
                        ? { ...(value.features as Row), models: (row.features as Row).models }
                        : set.features
                    Object.assign(row, set, { features })
                  } else {
                    row = { ...value, id: crypto.randomUUID() }
                    plans.push(row)
                  }
                  return [row]
                },
              }
            },
          }
        },
      }
    },
    select() {
      return {
        from(table: unknown) {
          return {
            async where(filter: (row: Row) => boolean) {
              return rows(table)
                .filter(filter)
                .map((r) => ({ ...r }))
            },
          }
        },
      }
    },
    update(table: unknown) {
      return {
        set(value: Row) {
          return {
            where(filter: (row: Row) => boolean) {
              return {
                async returning() {
                  const matched = rows(table).filter(filter)
                  for (const row of matched) Object.assign(row, value)
                  return matched
                },
              }
            },
          }
        },
      }
    },
  }
  return { db: api as unknown as Database, plans, prices, inTransaction: () => inTransaction }
}
function provider(id: 'stripe' | 'paypal', callback?: (input: PlanSyncInput) => void) {
  return {
    id,
    syncPlan: vi.fn(async (input: PlanSyncInput) => {
      callback?.(input)
      return { providerPriceId: input.providerPriceId ?? `${id}:${input.price.id}` }
    }),
  } as unknown as PaymentProvider
}

describe('offline catalog', () => {
  it('reuses immutable tuples across repeated seed and sync, excluding free; an off-catalog price in the same slot is retired', async () => {
    const state = memoryDb()
    await seedCatalog(state.db)
    const free = state.plans.find((p) => p.key === 'free')
    expect(free?.features).toEqual(DEFAULT_FREE_FEATURES)
    expect(state.prices).toHaveLength(10)
    expect(
      state.prices.every((p) => !p.active && String(p.providerPriceId).startsWith('unsynced:')),
    ).toBe(true)
    const stripe = provider('stripe', () => expect(state.inTransaction()).toBe(false))
    const paypal = provider('paypal')
    await syncCatalog(state.db, [stripe, paypal])
    const before = structuredClone(state.prices)
    state.prices.push({
      ...before[0],
      id: crypto.randomUUID(),
      amount: 123,
      providerPriceId: 'old-immutable',
    })
    await seedCatalog(state.db)
    await syncCatalog(state.db, [stripe, paypal])
    expect(state.plans).toHaveLength(4)
    expect(state.prices.slice(0, 10)).toEqual(before)
    expect(state.prices).toHaveLength(11)
    // 同槽位里不在目录的旧价（金额 123）被当作被替换的旧价：本地停用、编号不变，并按停用状态同步到提供方
    const historical = state.prices[10]
    expect(historical).toMatchObject({ active: false, providerPriceId: 'old-immutable' })
    for (const adapter of [stripe, paypal]) {
      const all = vi.mocked(adapter.syncPlan).mock.calls
      const retire = all.filter(([i]) => !i.price.active)
      expect(retire.every(([i]) => i.providerPriceId === 'old-immutable')).toBe(true)
      const calls = all.filter(([i]) => i.price.active)
      expect(calls).toHaveLength(10)
      expect(calls.every(([i]) => i.plan.key !== 'free' && i.price.active)).toBe(true)
      expect(
        calls
          .slice(5)
          .every(([i]) => i.providerPriceId && !i.providerPriceId.startsWith('unsynced:')),
      ).toBe(true)
      expect(calls[0]?.[0].idempotencyKey).toBe(calls[5]?.[0].idempotencyKey)
    }
  })

  it('commits successful prices and keeps failed or unattempted mappings inactive for retry', async () => {
    const state = memoryDb()
    await seedCatalog(state.db)
    const stripe = provider('stripe')
    vi.mocked(stripe.syncPlan)
      .mockImplementationOnce(async (i) => ({ providerPriceId: `stripe:${i.price.id}` }))
      .mockRejectedValueOnce(new Error('platform failure'))
    await expect(syncCatalog(state.db, [stripe])).rejects.toThrow('platform failure')
    expect(state.prices.filter((p) => p.active)).toHaveLength(1)
    expect(
      state.prices
        .filter((p) => !p.active)
        .every((p) => String(p.providerPriceId).startsWith('unsynced:')),
    ).toBe(true)
    await seedCatalog(state.db)
    await syncCatalog(state.db, [stripe])
    expect(state.prices.filter((p) => p.active)).toHaveLength(5)
  })

  it('Stripe 已归档的价格：重跑保留原 Price ID、本地保持停用并提示（本地与远端都已停用后重跑）', async () => {
    const state = memoryDb()
    await seedCatalog(state.db)
    await syncCatalog(state.db, [provider('stripe')], () => {})
    const pack = state.prices.find((p) => p.provider === 'stripe' && p.interval === null)
    if (!pack) throw new Error('missing stripe pack price')
    const mapped = pack.providerPriceId
    pack.active = false
    const archived = {
      id: 'stripe',
      syncPlan: vi.fn(async (input: PlanSyncInput) => ({
        providerPriceId: input.providerPriceId ?? `stripe:${input.price.id}`,
        active: input.price.id !== pack.id,
      })),
    } as unknown as PaymentProvider
    const warnings: string[] = []
    await syncCatalog(state.db, [archived], (message) => warnings.push(message))
    expect(pack.providerPriceId).toBe(mapped)
    expect(pack.active).toBe(false)
    // 编号按格式规则显示：替身编号 stripe:<id> 不是 Stripe 格式，只打固定标记
    expect(warnings).toEqual([expect.stringContaining('is archived on the provider')])
    expect(warnings[0]).toContain('[unrecognized price id]')
  })

  it('候选冲突：补上目录项后原样抛出，这一项不回写、保持停用', async () => {
    const state = memoryDb()
    await seedCatalog(state.db)
    const stripe = provider('stripe')
    vi.mocked(stripe.syncPlan).mockRejectedValueOnce(
      new CatalogMappingConflictError({
        provider: 'stripe',
        planPriceId: 'local-price',
        container: 'saas_plan_x',
        candidates: ['price_a', 'price_b'],
      }),
    )
    const error = await syncCatalog(state.db, [stripe]).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(CatalogMappingConflictError)
    expect((error as CatalogMappingConflictError).catalogItem).toMatch(
      /^\w+ (month|year|one-time) \d+$/,
    )
    expect((error as CatalogMappingConflictError).instructions()[0]).toContain('price_a, price_b')
    expect(state.prices.every((p) => !p.active)).toBe(true)
  })

  it('某一步请求失败：补上目录项后原样抛出，提示写明目录项、步骤和对象编号', async () => {
    const state = memoryDb()
    await seedCatalog(state.db)
    const stripe = provider('stripe')
    vi.mocked(stripe.syncPlan).mockRejectedValueOnce(
      new CatalogSyncStepError({
        provider: 'stripe',
        step: 'create the product',
        product: `saas_plan_${'0'.repeat(32)}`,
        planPriceId: '019a0000-0000-7000-8000-000000000004',
        reason: 'parameter_missing',
        cause: new Error('remote detail'),
      }),
    )
    const error = await syncCatalog(state.db, [stripe]).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(CatalogSyncStepError)
    const [line] = (error as CatalogSyncStepError).instructions()
    expect(line).toMatch(
      /^Catalog item \w+ (month|year|one-time) \d+ \(local plan_price 019a0000-0000-7000-8000-000000000004\)/,
    )
    expect(line).toContain(
      `step "create the product" for product saas_plan_${'0'.repeat(32)} (parameter_missing)`,
    )
    expect(line).not.toContain('remote detail')
    expect(state.prices.every((p) => !p.active)).toBe(true)
  })

  it('propagates immutable remote mismatch without recreating or rewriting the mapping', async () => {
    const state = memoryDb()
    await seedCatalog(state.db)
    const stripe = provider('stripe')
    await syncCatalog(state.db, [stripe])
    const before = structuredClone(state.prices)
    vi.mocked(stripe.syncPlan).mockRejectedValueOnce(new Error('Immutable price mismatch'))
    await expect(syncCatalog(state.db, [stripe])).rejects.toThrow('Immutable price mismatch')
    expect(state.prices).toEqual(before)
    expect(vi.mocked(stripe.syncPlan).mock.lastCall?.[0].providerPriceId).toBe(
      before[0]?.providerPriceId,
    )
  })
})

describe('套餐条款保护', () => {
  it('套餐已有同步过的价格时，改积分、有效期、续存或类型：seed 与同步都拒绝并写明只许改金额', async () => {
    const state = memoryDb()
    await seedCatalog(state.db)
    await syncCatalog(state.db, [provider('stripe')], () => {})
    const pro = EXAMPLE_CATALOG.find((entry) => entry.key === 'pro')
    if (!pro) throw new Error('missing pro')
    const original = pro.credits
    try {
      pro.credits = original + 1500
      await expect(seedCatalog(state.db)).rejects.toThrow(
        /Plan pro: credits .* already has synced prices\. Repricing may only change amounts/,
      )
      await expect(syncCatalog(state.db, [provider('stripe')], () => {})).rejects.toBeInstanceOf(
        CatalogTermsChangedError,
      )
      expect(state.plans.find((p) => p.key === 'pro')?.credits).toBe(original)
    } finally {
      pro.credits = original
    }
  })

  it('套餐还没有同步过的价格（只有占位）时，允许改积分', async () => {
    const state = memoryDb()
    await seedCatalog(state.db)
    const pro = EXAMPLE_CATALOG.find((entry) => entry.key === 'pro')
    if (!pro) throw new Error('missing pro')
    const original = pro.credits
    try {
      pro.credits = original + 1500
      await seedCatalog(state.db)
      expect(state.plans.find((p) => p.key === 'pro')?.credits).toBe(original + 1500)
      expect(await catalogTermsProblems(state.db)).toEqual([])
    } finally {
      pro.credits = original
    }
  })
})

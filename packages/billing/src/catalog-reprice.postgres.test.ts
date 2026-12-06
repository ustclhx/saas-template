import { createDb, type Database, plan, planPrice } from '@saas/db'
import { readLocalEnv } from '@saas/db/worktree-env'
import { and, eq, inArray } from 'drizzle-orm'
import { afterAll, describe, expect, it, vi } from 'vitest'
import {
  CatalogArchiveIncompleteError,
  EXAMPLE_CATALOG,
  seedCatalog,
  syncCatalog,
} from './catalog.ts'
import type { PaymentProvider, PlanSyncInput } from './provider.ts'

// 调价时停用旧价：新价就绪 → 归档远端旧价 → 同一事务里启用新价、停用旧价；任何一步失败保持原状，重跑收敛。
const url = readLocalEnv('CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE')
const migrationUrl = readLocalEnv('MIGRATION_DATABASE_URL')
if (!url || !migrationUrl)
  throw new Error('Catalog tests require both isolated worktree database URLs')
const app = new URL(url)
if (
  !(/^\/saas_wt_[a-z0-9_]+$/.test(app.pathname) || (process.env.CI && app.pathname === '/saas_ci'))
)
  throw new Error('Catalog tests require an isolated saas_wt_* database')
const db = createDb({ connectionString: url })
afterAll(() => db.$client.end())

/**
 * 远端替身：记录每个价格是否可售；归档先读状态、已归档跳过；同一幂等键的响应（成功或失败）会被缓存重放，
 * 与 Stripe 的幂等语义一致（缓存期内同键只回放第一次的结果，不再执行）。
 */
function provider(id: 'stripe' | 'paypal', archive = true) {
  const remoteActive = new Map<string, boolean>()
  const cached = new Map<string, Error | null>()
  const writes: string[] = []
  const keys: string[] = []
  const failNext: Error[] = []
  const fake = {
    id,
    remoteActive,
    writes,
    keys,
    failNext,
    syncPlan: vi.fn(async (input: PlanSyncInput) => {
      const mapping = input.providerPriceId ?? `mock_${id}_${input.price.id.replaceAll('-', '')}`
      if (!remoteActive.has(mapping)) remoteActive.set(mapping, true)
      // 像 PayPal 适配器：同步一条本地已停用的价格时，读远端状态后停用对应计划
      if (!archive && input.providerPriceId && !input.price.active) {
        keys.push(input.idempotencyKey)
        const failure = failNext.shift()
        if (failure) throw failure
        if (remoteActive.get(mapping)) {
          remoteActive.set(mapping, false)
          writes.push(mapping)
        }
      }
      return { providerPriceId: mapping, active: remoteActive.get(mapping) }
    }),
    ...(archive && {
      archivePrice: vi.fn(async (input: { providerPriceId: string; idempotencyKey: string }) => {
        keys.push(input.idempotencyKey)
        if (remoteActive.get(input.providerPriceId) === false) return
        if (cached.has(input.idempotencyKey)) {
          const replay = cached.get(input.idempotencyKey)
          if (replay) throw replay
          return
        }
        const failure = failNext.shift()
        cached.set(input.idempotencyKey, failure ?? null)
        if (failure) throw failure
        remoteActive.set(input.providerPriceId, false)
        writes.push(input.providerPriceId)
      }),
    }),
  }
  return fake as unknown as PaymentProvider & typeof fake
}

/** 本地切换事务在提交前失败（模拟数据库写入或提交出错）：整个切换回滚 */
function failingSwitch(target: Database): Database {
  return new Proxy(target, {
    get(object, key, receiver) {
      if (key !== 'transaction') return Reflect.get(object, key, receiver)
      return (fn: (tx: Database) => Promise<unknown>) =>
        object.transaction(async (tx) => {
          await fn(tx as unknown as Database)
          throw new Error('local switch failed')
        })
    },
  })
}

const rollback = new Error('rollback reprice fixture')

/**
 * 在可回滚的事务里：seed + 首次同步（全部启用），再把 Pro 月付当前价改成 1500（成为仍在出售的旧价），
 * 重新 seed 生成目录里的 1900 新占位。返回旧价与新价的编号。
 */
async function repriced(
  run: (
    fx: Database,
    ids: { old: string; next: string; oldMapping: string },
    providers: { stripe: ReturnType<typeof provider>; paypal: ReturnType<typeof provider> },
  ) => Promise<void>,
) {
  await expect(
    db.transaction(async (tx) => {
      const fx = tx as unknown as Database
      await seedCatalog(fx)
      const stripe = provider('stripe')
      const paypal = provider('paypal', false)
      await syncCatalog(fx, [stripe, paypal], () => {})
      const [pro] = await fx.select().from(plan).where(eq(plan.key, 'pro'))
      if (!pro) throw new Error('Missing pro plan')
      const [current] = await fx
        .select()
        .from(planPrice)
        .where(
          and(
            eq(planPrice.planId, pro.id),
            eq(planPrice.provider, 'stripe'),
            eq(planPrice.interval, 'month'),
            eq(planPrice.amount, 1900),
          ),
        )
      if (!current?.active) throw new Error('Expected the synced Pro monthly price to be active')
      await fx.update(planPrice).set({ amount: 1500 }).where(eq(planPrice.id, current.id))
      await seedCatalog(fx)
      const [next] = await fx
        .select()
        .from(planPrice)
        .where(
          and(
            eq(planPrice.planId, pro.id),
            eq(planPrice.provider, 'stripe'),
            eq(planPrice.interval, 'month'),
            eq(planPrice.amount, 1900),
          ),
        )
      if (!next || next.active) throw new Error('Expected a new inactive 1900 placeholder')
      stripe.syncPlan.mockClear()
      stripe.archivePrice?.mockClear()
      stripe.keys.length = 0
      stripe.writes.length = 0
      await run(
        fx,
        { old: current.id, next: next.id, oldMapping: current.providerPriceId },
        {
          stripe,
          paypal,
        },
      )
      throw rollback
    }),
  ).rejects.toBe(rollback)
}

async function rows(fx: Database, ids: string[]) {
  const found = await fx.select().from(planPrice).where(inArray(planPrice.id, ids))
  return Object.fromEntries(found.map((row) => [row.id, row]))
}

/** 站内可售：本地启用的价格里，这个套餐周期只剩新价 */
async function selling(fx: Database, ids: { old: string; next: string }) {
  const found = await rows(fx, [ids.old, ids.next])
  return { old: found[ids.old]?.active, next: found[ids.next]?.active }
}

describe('调价时停用旧价（隔离库）', () => {
  it('成功：先本地切换再归档远端旧价，编号不变；键带旧价、新价和本次运行；重跑不再写远端、数据不变', async () => {
    await repriced(async (fx, ids, { stripe }) => {
      const warn = vi.fn()
      await syncCatalog(fx, [stripe], warn)
      const after = await rows(fx, [ids.old, ids.next])
      expect(after[ids.next]?.active).toBe(true)
      expect(after[ids.old]).toMatchObject({ active: false, providerPriceId: ids.oldMapping })
      expect(stripe.remoteActive.get(ids.oldMapping)).toBe(false)
      expect(stripe.writes).toEqual([ids.oldMapping])
      expect(stripe.keys[0]).toMatch(
        new RegExp(`^catalog:archive:stripe:${ids.old}:${ids.next}:[0-9a-f-]{36}$`),
      )
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('Checkout always reads live prices'),
      )
      const selling = await fx
        .select()
        .from(planPrice)
        .where(and(eq(planPrice.provider, 'stripe'), eq(planPrice.active, true)))
      const slots = selling.map((p) => `${p.planId}|${p.interval}|${p.currency}`)
      expect(new Set(slots).size).toBe(slots.length)
      await syncCatalog(fx, [stripe], () => {})
      expect(stripe.writes).toEqual([ids.oldMapping])
      expect(await rows(fx, [ids.old, ids.next])).toEqual(after)
    })
  })

  it('归档前失败（建新价失败）：旧价照卖、新价不启用、远端不动；重跑收敛', async () => {
    await repriced(async (fx, ids, { stripe }) => {
      stripe.syncPlan.mockImplementationOnce(async () => {
        throw new Error('create failed')
      })
      await expect(syncCatalog(fx, [stripe], () => {})).rejects.toThrow('create failed')
      expect(await selling(fx, ids)).toEqual({ old: true, next: false })
      expect(stripe.archivePrice).not.toHaveBeenCalled()
      await syncCatalog(fx, [stripe], () => {})
      expect(await selling(fx, ids)).toEqual({ old: false, next: true })
      expect(stripe.remoteActive.get(ids.oldMapping)).toBe(false)
    })
  })

  it('本地提交失败：整体回滚，旧价照卖、新价不启用，远端不归档；重跑收敛', async () => {
    await repriced(async (fx, ids, { stripe }) => {
      await expect(syncCatalog(failingSwitch(fx), [stripe], () => {})).rejects.toThrow(
        'local switch failed',
      )
      expect(await selling(fx, ids)).toEqual({ old: true, next: false })
      expect(stripe.archivePrice).not.toHaveBeenCalled()
      expect(stripe.remoteActive.get(ids.oldMapping)).toBe(true)
      await syncCatalog(fx, [stripe], () => {})
      expect(await selling(fx, ids)).toEqual({ old: false, next: true })
      expect(stripe.remoteActive.get(ids.oldMapping)).toBe(false)
    })
  })

  it('本地提交后、归档前中断：站内只卖新价，同步报错提示重跑；重跑补归档', async () => {
    await repriced(async (fx, ids, { stripe }) => {
      stripe.failNext.push(new Error('process interrupted'))
      await expect(syncCatalog(fx, [stripe], () => {})).rejects.toBeInstanceOf(
        CatalogArchiveIncompleteError,
      )
      expect(await selling(fx, ids)).toEqual({ old: false, next: true })
      expect(stripe.remoteActive.get(ids.oldMapping)).toBe(true)
      await syncCatalog(fx, [stripe], () => {})
      expect(stripe.remoteActive.get(ids.oldMapping)).toBe(false)
      expect(await selling(fx, ids)).toEqual({ old: false, next: true })
    })
  })

  it('停用失败的提示：旧价编号按演练同样的格式规则显示，格式不对的不回显原值', async () => {
    await repriced(async (fx, ids, { stripe }) => {
      const odd = "bad id'secret-marker"
      await fx.update(planPrice).set({ providerPriceId: odd }).where(eq(planPrice.id, ids.old))
      stripe.remoteActive.set(odd, true)
      stripe.failNext.push(new Error('rejected before request'))
      const warn = vi.fn()
      await expect(syncCatalog(fx, [stripe], warn)).rejects.toBeInstanceOf(
        CatalogArchiveIncompleteError,
      )
      const printed = warn.mock.calls.map(([line]) => String(line)).join('\n')
      expect(printed).toContain('[unrecognized price id]')
      expect(printed).not.toContain('secret-marker')
    })
  })

  it('归档失败被缓存（同键重放 500）：重跑换本次运行的新键，按远端实际状态补归档', async () => {
    await repriced(async (fx, ids, { stripe }) => {
      stripe.failNext.push(new Error('stripe 500'))
      await expect(syncCatalog(fx, [stripe], () => {})).rejects.toBeInstanceOf(
        CatalogArchiveIncompleteError,
      )
      await syncCatalog(fx, [stripe], () => {})
      expect(stripe.remoteActive.get(ids.oldMapping)).toBe(false)
      const [first, second] = stripe.keys
      expect(first).not.toBe(second)
      expect(second).toContain(`:${ids.old}:${ids.next}:`)
    })
  })

  it('回滚用同步脚本、与调价同顺序：旧价在平台未恢复时不切换；在平台恢复旧价、目录改回旧金额后，同一事务切回旧价并停用远端新价', async () => {
    await repriced(async (fx, ids, { stripe }) => {
      await syncCatalog(fx, [stripe], () => {})
      const [next] = await fx.select().from(planPrice).where(eq(planPrice.id, ids.next))
      const nextMapping = next?.providerPriceId ?? ''
      const proMonth = EXAMPLE_CATALOG.find((e) => e.key === 'pro')?.prices.find(
        (p) => p.interval === 'month',
      )
      if (!proMonth) throw new Error('missing pro monthly catalog price')
      const amount = proMonth.amount
      try {
        // 目录改回旧金额，但还没在 Stripe 恢复旧价：不切换，新价照卖，提示先恢复
        proMonth.amount = 1500
        const warn = vi.fn()
        await syncCatalog(fx, [stripe], warn)
        expect(await selling(fx, ids)).toEqual({ old: false, next: true })
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('is archived on the provider'))
        // 先在 Stripe 恢复旧价，再跑同步：同一事务切回旧价，提交后归档远端新价
        stripe.remoteActive.set(ids.oldMapping, true)
        await syncCatalog(fx, [stripe], () => {})
        expect(await selling(fx, ids)).toEqual({ old: true, next: false })
        expect(stripe.remoteActive.get(nextMapping)).toBe(false)
        // 回滚后再调价：目录改回新金额、在 Stripe 恢复目标新价后同步，按实际状态重新归档旧价
        proMonth.amount = amount
        stripe.remoteActive.set(nextMapping, true)
        await syncCatalog(fx, [stripe], () => {})
        expect(await selling(fx, ids)).toEqual({ old: false, next: true })
        expect(stripe.remoteActive.get(ids.oldMapping)).toBe(false)
      } finally {
        proMonth.amount = amount
      }
    })
  })

  it('PayPal：本地提交后按本地停用状态同步旧计划，计划自动停用；提交失败不动远端；停用失败只提示、重跑补上', async () => {
    await expect(
      db.transaction(async (tx) => {
        const fx = tx as unknown as Database
        await seedCatalog(fx)
        const paypal = provider('paypal', false)
        await syncCatalog(fx, [paypal], () => {})
        const [team] = await fx.select().from(plan).where(eq(plan.key, 'team'))
        const [current] = await fx
          .select()
          .from(planPrice)
          .where(
            and(
              eq(planPrice.planId, team?.id ?? ''),
              eq(planPrice.provider, 'paypal'),
              eq(planPrice.interval, 'year'),
            ),
          )
        if (!current) throw new Error('Missing team yearly PayPal price')
        await fx.update(planPrice).set({ amount: 45000 }).where(eq(planPrice.id, current.id))
        await seedCatalog(fx)
        await expect(syncCatalog(failingSwitch(fx), [paypal], () => {})).rejects.toThrow(
          'local switch failed',
        )
        expect(paypal.remoteActive.get(current.providerPriceId)).toBe(true)
        paypal.failNext.push(new Error('paypal 503'))
        const warn = vi.fn()
        await expect(syncCatalog(fx, [paypal], warn)).rejects.toBeInstanceOf(
          CatalogArchiveIncompleteError,
        )
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining('existing subscriptions keep renewing'),
        )
        const [old] = await fx.select().from(planPrice).where(eq(planPrice.id, current.id))
        expect(old).toMatchObject({ active: false, providerPriceId: current.providerPriceId })
        expect(paypal.remoteActive.get(current.providerPriceId)).toBe(true)
        await syncCatalog(fx, [paypal], () => {})
        expect(paypal.remoteActive.get(current.providerPriceId)).toBe(false)
        expect(paypal.writes).toEqual([current.providerPriceId])
        throw rollback
      }),
    ).rejects.toBe(rollback)
  })
})

import { type Database, type Plan, type PlanPrice, plan, planPrice } from '@saas/db'
import { DEFAULT_FREE_FEATURES } from '@saas/entitlements'
import { newId } from '@saas/shared'
import { and, eq, isNull, sql } from 'drizzle-orm'
import {
  CatalogMappingConflictError,
  CatalogSyncStepError,
  type PaymentProvider,
} from './provider.ts'

/**
 * 只把格式确定的价格编号原样打印：Stripe Price ID（price_ 开头）、PayPal 计划（P- 开头）与本地占位
 * （unsynced:<提供方>:<编号>）；其他内容（误填的连接串、带引号的文本等）一律不回显，打印固定标记。
 * 演练输出与写入时的提示共用这条规则，控制台遮挡只作为第二道防线。
 */
export const UNRECOGNIZED_PRICE_ID = '[unrecognized price id]'

export function shownMapping(mapping: string): string {
  return /^price_[A-Za-z0-9_]{1,255}$/.test(mapping) ||
    /^P-[A-Z0-9]{1,64}$/.test(mapping) ||
    /^unsynced:[a-z]+:[A-Za-z0-9-]{1,64}$/.test(mapping)
    ? mapping
    : UNRECOGNIZED_PRICE_ID
}

/** 本地已切换、但部分被替换的旧价没能在支付平台上归档；重跑同步会补归档。消息只含固定文本和数量 */
export class CatalogArchiveIncompleteError extends Error {
  readonly count: number
  constructor(count: number) {
    super(
      `${count} replaced price(s) were not archived on the payment provider; local prices are already switched. Rerun the sync to retry archiving.`,
    )
    this.count = count
  }
}

/** Template examples in USD cents, not approved business prices. Model permissions are managed in the admin console. */
export const EXAMPLE_CATALOG = [
  {
    key: 'free',
    name: 'Free',
    type: 'subscription',
    credits: 0,
    creditExpiryDays: null,
    rollover: false,
    features: DEFAULT_FREE_FEATURES,
    sort: 0,
    active: true,
    prices: [],
  },
  {
    key: 'pro',
    name: 'Pro (template example)',
    type: 'subscription',
    credits: 1000,
    creditExpiryDays: null,
    rollover: false,
    features: {
      ...DEFAULT_FREE_FEATURES,
      models: [],
      maxConcurrentTasks: 10,
      storageGb: 50,
      watermark: false,
    },
    sort: 10,
    active: true,
    prices: [
      { interval: 'month', amount: 1900 },
      { interval: 'year', amount: 19000 },
    ],
  },
  {
    key: 'team',
    name: 'Team (template example)',
    type: 'subscription',
    credits: 5000,
    creditExpiryDays: null,
    rollover: false,
    features: {
      ...DEFAULT_FREE_FEATURES,
      models: [],
      maxConcurrentTasks: 30,
      maxSeats: 10,
      storageGb: 200,
      publicApi: true,
      priorityQueue: true,
      watermark: false,
    },
    sort: 20,
    active: true,
    prices: [
      { interval: 'month', amount: 4900 },
      { interval: 'year', amount: 49000 },
    ],
  },
  {
    key: 'credit_pack',
    name: 'Credit pack (template example)',
    type: 'credit_pack',
    credits: 1000,
    creditExpiryDays: 365,
    rollover: false,
    features: DEFAULT_FREE_FEATURES,
    sort: 0,
    active: true,
    prices: [{ interval: null, amount: 1000 }],
  },
] satisfies (Omit<typeof plan.$inferInsert, 'id'> & {
  prices: { interval: PlanPrice['interval']; amount: number }[]
})[]

const PROVIDERS = ['stripe', 'paypal'] as const
function tuple(
  planId: string,
  provider: PlanPrice['provider'],
  interval: PlanPrice['interval'],
  amount: number,
) {
  return and(
    eq(planPrice.planId, planId),
    eq(planPrice.provider, provider),
    interval === null ? isNull(planPrice.interval) : eq(planPrice.interval, interval),
    eq(planPrice.amount, amount),
    eq(planPrice.currency, 'USD'),
  )
}

/**
 * 决定一笔已付款「按什么成交」的套餐条款。旧价停用后，调价前打开的付款页仍按旧价入账，积分等条款却读共享的套餐行；
 * 所以套餐一旦有同步过的价格，就只许改金额，改这些条款要新建套餐。
 */
const PLAN_TERMS = ['type', 'credits', 'creditExpiryDays', 'rollover'] as const

export class CatalogTermsChangedError extends Error {}

/** 目录里的条款与库里不同、且该套餐已有同步过的价格（在售或已停用）时，逐条列出问题；只含套餐键、字段名和数值 */
export async function catalogTermsProblems(
  db: Pick<Database, 'select'>,
  catalog: readonly (typeof EXAMPLE_CATALOG)[number][] = EXAMPLE_CATALOG,
): Promise<string[]> {
  const problems: string[] = []
  for (const example of catalog) {
    const [local] = await db.select().from(plan).where(eq(plan.key, example.key))
    if (!local) continue
    const changed = PLAN_TERMS.filter(
      (field) =>
        (local as Record<string, unknown>)[field] !== (example as Record<string, unknown>)[field],
    )
    if (!changed.length) continue
    const prices = await db.select().from(planPrice).where(eq(planPrice.planId, local.id))
    if (!prices.some((price) => !price.providerPriceId.startsWith('unsynced:'))) continue
    for (const field of changed)
      problems.push(
        `Plan ${example.key}: ${field} ${String((local as Record<string, unknown>)[field])} -> ${String((example as Record<string, unknown>)[field])}, but the plan already has synced prices. Repricing may only change amounts; to change credits, expiry, rollover or type, create a new plan.`,
      )
  }
  return problems
}

/** Database only: no provider construction, credentials, or network access. */
export async function seedCatalog(db: Database): Promise<void> {
  await db.transaction(async (tx) => {
    const problems = await catalogTermsProblems(tx as unknown as Database)
    if (problems.length) throw new CatalogTermsChangedError(problems.join('\n'))
    for (const { prices, ...values } of EXAMPLE_CATALOG) {
      const [localPlan] = await tx
        .insert(plan)
        .values(values)
        .onConflictDoUpdate({
          target: plan.key,
          set: {
            ...values,
            // 重跑 seed 保留后台授权；在同一个 upsert 内合并，避免覆盖并发编辑。
            features: sql`excluded.features || jsonb_build_object('models', ${plan.features}->'models')`,
          },
        })
        .returning()
      if (!localPlan) throw new Error('Catalog plan upsert returned no row')
      // The upsert locks the plan until commit, serializing tuple creation across seed runs.
      for (const provider of PROVIDERS) {
        for (const price of prices) {
          const existing = await tx
            .select()
            .from(planPrice)
            .where(tuple(localPlan.id, provider, price.interval, price.amount))
          if (existing.length) continue
          const id = newId()
          await tx.insert(planPrice).values({
            id,
            planId: localPlan.id,
            provider,
            providerPriceId: `unsynced:${provider}:${id}`,
            interval: price.interval,
            amount: price.amount,
            currency: 'USD',
            active: false,
          })
        }
      }
    }
  })
}

/**
 * Sync only current example tuples; obsolete immutable prices retain their historical mapping.
 *
 * 调价（目录金额变了）时，新价就绪后停用被它替换的旧价，避免新旧两个价格同时出售。顺序：
 * 1. 建或找回新价并核对（syncPlan）；
 * 2. 同一个本地事务里启用新价、停用旧价——提交前任何一步失败都停在原状（旧价照卖，新价不启用）；
 *    提交后站内只卖新价；调价前已打开、之后才付款的旧付款页照样入账，按旧价自带的套餐与积分成交；
 * 3. 提交成功后再停用远端旧价：Stripe 归档（archivePrice：先读远端状态，已归档就跳过；幂等键带上新价编号和本次运行编号），
 *    只停用、不删除、不改编号；没有归档接口的提供方（PayPal）按本地已停用的状态同步旧计划，由适配器停用计划
 *    （只挡新订阅，已有订阅照常续费）。远端停用失败只提示、不回滚本地，整次同步最后报错；重跑会再核对同一槽位的旧价并补上。
 * 已有订阅照旧按旧价续费（续费不要求价格启用）。
 */
export async function syncCatalog(
  db: Database,
  providers: readonly PaymentProvider[],
  // 远端价格已归档、本地却准备出售时的提示；默认打到标准错误
  warn: (message: string) => void = (message) => console.warn(message),
): Promise<number> {
  let synced = 0
  // 本次运行编号：归档请求的幂等键带上它，回滚后再次调价或上次被缓存成失败的请求不会拿到旧响应
  const runId = newId()
  const archiveFailures: string[] = []
  let switched = 0
  // 套餐条款被改过（绕过 seed 直接改库，或目录改了还没 seed）时不同步：旧价成交的含义会跟着变
  const termProblems = await catalogTermsProblems(db)
  if (termProblems.length) throw new CatalogTermsChangedError(termProblems.join('\n'))
  for (const provider of providers) {
    for (const example of EXAMPLE_CATALOG) {
      if (!example.prices.length) continue // Free has no remote price or checkout.
      const [localPlan] = await db.select().from(plan).where(eq(plan.key, example.key))
      if (!localPlan) throw new Error(`Seed catalog before syncing ${example.key}`)
      for (const intended of example.prices) {
        const prices = await db
          .select()
          .from(planPrice)
          .where(tuple(localPlan.id, provider.id, intended.interval, intended.amount))
        if (prices.length !== 1)
          throw new Error(`Expected one seeded price for ${example.key}/${provider.id}`)
        const price = prices[0] as PlanPrice
        const existingId = price.providerPriceId.startsWith('unsynced:')
          ? undefined
          : price.providerPriceId
        // Remote I/O is deliberately outside a database transaction. Desired activation is
        // separate from local readiness: placeholders must remain inactive on failure.
        const remote = await provider
          .syncPlan({
            plan: localPlan as Plan,
            price: { ...price, active: true },
            ...(existingId ? { providerPriceId: existingId } : {}),
            idempotencyKey: `catalog:${provider.id}:${price.id}`,
          })
          .catch((error: unknown) => {
            // 候选冲突和某一步请求失败都补上目录项，方便执行人对照
            if (
              error instanceof CatalogMappingConflictError ||
              error instanceof CatalogSyncStepError
            )
              error.catalogItem = `${example.key} ${intended.interval ?? 'one-time'} ${intended.amount}`
            throw error
          })
        if (!remote.providerPriceId || remote.providerPriceId.startsWith('unsynced:'))
          throw new Error('Provider returned an invalid catalog mapping')
        if (existingId && remote.providerPriceId !== existingId)
          throw new Error('Provider changed an immutable catalog mapping')
        // 只有远端仍可售且套餐启用才启用本地价格；Stripe 已归档的价格保留原 Price ID，本地保持停用
        const sellable = localPlan.active && remote.active !== false
        if (localPlan.active && remote.active === false)
          warn(
            `${provider.id} price ${shownMapping(remote.providerPriceId)} for ${example.key} is archived on the provider; local price stays inactive. Reactivate it in the provider dashboard (or replace the catalog price) before selling.`,
          )
        // 同槽位（同套餐、同提供方、同周期、同币种）里不是这条的其他价格；只有新价可售时才处理
        const others = sellable
          ? (
              await db
                .select()
                .from(planPrice)
                .where(
                  and(
                    eq(planPrice.planId, localPlan.id),
                    eq(planPrice.provider, provider.id),
                    intended.interval === null
                      ? isNull(planPrice.interval)
                      : eq(planPrice.interval, intended.interval),
                    eq(planPrice.currency, price.currency),
                  ),
                )
            ).filter((old) => old.id !== price.id)
          : []
        // 仍在出售的旧价要在本地停用；已停用的旧价也再核对一次远端（上次归档失败或被中断时补归档）
        const selling = others.filter((old) => old.active)
        if (
          price.providerPriceId !== remote.providerPriceId ||
          price.active !== sellable ||
          selling.length
        ) {
          // 同一个本地事务里启用新价、停用旧价：任何一步失败整体回滚，旧价仍在出售
          await db.transaction(async (tx) => {
            const updated = await tx
              .update(planPrice)
              .set({ providerPriceId: remote.providerPriceId, active: sellable })
              .where(
                and(
                  eq(planPrice.id, price.id),
                  eq(planPrice.providerPriceId, price.providerPriceId),
                ),
              )
              .returning()
            if (!updated.length) {
              const [current] = await tx.select().from(planPrice).where(eq(planPrice.id, price.id))
              if (current?.providerPriceId !== remote.providerPriceId)
                throw new Error('Concurrent catalog mapping changed')
            }
            for (const old of selling)
              await tx
                .update(planPrice)
                .set({ active: false })
                .where(and(eq(planPrice.id, old.id), eq(planPrice.active, true)))
                .returning()
          })
          if (selling.length) switched++
        }
        // 本地已提交：再处理远端旧价
        for (const old of others) {
          if (old.providerPriceId.startsWith('unsynced:')) continue // 没有远端对象
          const idempotencyKey = `catalog:archive:${provider.id}:${old.id}:${price.id}:${runId}`
          try {
            if (provider.archivePrice)
              await provider.archivePrice({ providerPriceId: old.providerPriceId, idempotencyKey })
            else if (old.interval !== null)
              // 没有归档接口的提供方（PayPal）：按本地已停用的状态同步旧计划，适配器读远端状态后停用计划；
              // 停用计划只挡新订阅，已有订阅照常续费。一次性积分包在 PayPal 上没有远端计划。
              await provider.syncPlan({
                plan: localPlan as Plan,
                price: { ...old, active: false },
                providerPriceId: old.providerPriceId,
                idempotencyKey,
              })
          } catch {
            archiveFailures.push(
              `${provider.id} ${example.key} ${shownMapping(old.providerPriceId)}`,
            )
            warn(
              `Could not deactivate the replaced ${provider.id} price ${shownMapping(old.providerPriceId)} for ${example.key} on the provider. The site already sells only the new price; rerun the sync to retry, or deactivate it in the ${provider.id} dashboard (existing subscriptions keep renewing).`,
            )
          }
        }
        synced++
      }
    }
  }
  if (switched)
    warn(
      'Prices switched. Checkout always reads live prices. Public pricing pages update within about 1 hour only while the database is reachable and requests keep arriving; pages already open refresh hourly or on reload; redeploying an existing build does not rebuild the first-paint snapshot (a new web build does).',
    )
  if (archiveFailures.length) throw new CatalogArchiveIncompleteError(archiveFailures.length)
  return synced
}

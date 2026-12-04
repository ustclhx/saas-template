#!/usr/bin/env -S node --experimental-strip-types
import { createDb, plan, planPrice } from '@saas/db'
import { and, eq, inArray } from 'drizzle-orm'
import { isMain } from '../../../scripts/lib/is-main.mjs'
import { EXAMPLE_CATALOG, syncCatalog } from '../src/catalog.ts'
import { createStripeProvider } from '../src/stripe/adapter.ts'

/**
 * 正式环境 Stripe 价格映射（移植自 xuanxue-saas 的 billing:sync-stripe-live，去掉其多币种本地化商品）：
 * 在 live 账户按目录（catalog.ts 的 EXAMPLE_CATALOG，衍生项目改成自己的价目）创建 Product / Price，
 * 并把 Price ID 写回 plan_price。测试模式的 billing:sync 不允许 live，这里是唯一的 live 入口。
 *
 * - 默认只演练：未设置 BILLING_SYNC_CONFIRM=stripe-live 时只读库列出现状和将创建的价格，不调用 Stripe、不写库，
 *   因此演练不需要 Stripe 密钥（可用只读库连接）。
 * - 写入才要求 sk_live_ / rk_live_ 密钥；目标库名必须与 BILLING_SYNC_DATABASE_CONFIRM 一致，防止写错库。
 * - 重跑幂等：已映射的价格交给 syncCatalog 按原 Price ID 核对，不会改指向；目录外的旧占位单独标注、不计入新增。
 * - 只读显式注入的进程环境（不读 .env.local），生产密钥不落盘。
 * 在正式账户第一次写入前，先把演练输出给使用者确认（会在 live 账户创建对象）。
 */
export function liveSyncConfig(env: NodeJS.ProcessEnv = process.env) {
  const apply = env.BILLING_SYNC_CONFIRM === 'stripe-live'
  const secretKey = env.STRIPE_SECRET_KEY
  if (apply && (!secretKey || !/^(sk|rk)_live_/.test(secretKey)))
    throw new Error('Explicit Stripe live credentials are required')
  const connectionString = env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE
  if (!connectionString) throw new Error('Explicit billing database URL is required')
  let target: URL
  try {
    target = new URL(connectionString)
  } catch {
    throw new Error('Invalid billing database URL')
  }
  if (!['postgres:', 'postgresql:'].includes(target.protocol))
    throw new Error('Expected a PostgreSQL billing database URL')
  const database = decodeURIComponent(target.pathname.slice(1))
  if (!database || env.BILLING_SYNC_DATABASE_CONFIRM !== database)
    throw new Error('BILLING_SYNC_DATABASE_CONFIRM must match the target database name')
  return apply
    ? { apply: true as const, secretKey: secretKey as string, connectionString }
    : { apply: false as const, connectionString }
}

export interface LiveSyncRow {
  key: string
  currency: string
  amount: number
  mapping: string
  /** 订阅周期；积分包为 null */
  interval: string | null
}

const label = (row: LiveSyncRow) =>
  `${row.key} ${row.currency} ${row.amount}${row.interval ? ` /${row.interval}` : ''}`

const tupleKey = (row: Pick<LiveSyncRow, 'key' | 'currency' | 'amount' | 'interval'>) =>
  `${row.key}|${row.currency}|${row.amount}|${row.interval ?? ''}`

/** 当前目录中的价格元组（目录价格均为 USD，与 seed 一致）；写入（syncCatalog）只遍历这些元组 */
export function catalogTuples(): Set<string> {
  return new Set(
    EXAMPLE_CATALOG.flatMap((entry) =>
      entry.prices.map((price) =>
        tupleKey({
          key: entry.key,
          currency: 'USD',
          amount: price.amount,
          interval: price.interval,
        }),
      ),
    ),
  )
}

/** 现状清单与演练要创建的价格；只用数据库数据，不调用 Stripe。目录外的未映射占位单独标注且不计入新增 */
export function describeLiveSync(
  rows: readonly LiveSyncRow[],
  catalog?: ReadonlySet<string>,
): string[] {
  const unsynced = (row: LiveSyncRow) => row.mapping.startsWith('unsynced:')
  const inCatalog = (row: LiveSyncRow) => !catalog || catalog.has(tupleKey(row))
  const pending = rows.filter((row) => unsynced(row) && inCatalog(row))
  const status = (row: LiveSyncRow) =>
    !unsynced(row)
      ? row.mapping
      : inCatalog(row)
        ? 'unsynced'
        : 'unsynced (not in catalog, ignored)'
  return [
    ...rows.map((row) => `${label(row)} ${status(row)}`),
    `Would create ${pending.length} live Stripe prices:`,
    ...pending.map((row) => `  + ${label(row)}`),
  ]
}

async function run(config: ReturnType<typeof liveSyncConfig>) {
  const db = createDb({ connectionString: config.connectionString })
  try {
    const rows = await db
      .select({
        key: plan.key,
        currency: planPrice.currency,
        amount: planPrice.amount,
        mapping: planPrice.providerPriceId,
        interval: planPrice.interval,
      })
      .from(planPrice)
      .innerJoin(plan, eq(plan.id, planPrice.planId))
      .where(
        and(
          eq(planPrice.provider, 'stripe'),
          inArray(
            plan.key,
            EXAMPLE_CATALOG.filter((entry) => entry.prices.length > 0).map((entry) => entry.key),
          ),
        ),
      )
      .orderBy(plan.key, planPrice.currency, planPrice.amount)
    for (const line of describeLiveSync(rows, catalogTuples())) console.log(line)
    if (!config.apply) {
      console.log('Dry run: set BILLING_SYNC_CONFIRM=stripe-live to create live mappings.')
      return
    }
    const stripe = createStripeProvider({
      secretKey: config.secretKey,
      webhookSecret: '',
      expectedMode: 'live',
    })
    console.log(`Synced ${await syncCatalog(db, [stripe])} live Stripe price mappings.`)
  } finally {
    await db.$client.end()
  }
}

if (isMain(import.meta.url)) {
  let config: ReturnType<typeof liveSyncConfig>
  try {
    // 校验错误只含固定文本；驱动与 Stripe 错误可能含连接信息或请求细节，不直接打印。
    config = liveSyncConfig()
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Invalid live sync configuration')
    process.exit(1)
  }
  try {
    await run(config)
  } catch {
    console.error('Live Stripe sync failed')
    process.exitCode = 1
  }
}

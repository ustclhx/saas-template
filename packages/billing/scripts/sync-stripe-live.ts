#!/usr/bin/env -S node --experimental-strip-types
import { createDb, plan, planPrice } from '@saas/db'
import { databaseName } from '@saas/db/test-database'
import { redactConsoleOutput } from '@saas/shared'
import { eq } from 'drizzle-orm'
import { isMain } from '../../../scripts/lib/is-main.mjs'
import { EXAMPLE_CATALOG, syncCatalog } from '../src/catalog.ts'
import { CatalogMappingConflictError } from '../src/provider.ts'
import { createStripeProvider } from '../src/stripe/adapter.ts'

/**
 * 正式环境 Stripe 价格映射（移植自 xuanxue-saas 的 billing:sync-stripe-live，去掉其多币种本地化商品）：
 * 在 live 账户按目录（catalog.ts 的 EXAMPLE_CATALOG，衍生项目改成自己的价目）创建 Product / Price，
 * 并把 Price ID 写回 plan_price。测试模式的 billing:sync 不允许 live，这里是唯一的 live 入口。
 *
 * - 默认只演练：未设置 BILLING_SYNC_CONFIRM=stripe-live 时只读库列出现状和将创建的价格，不调用 Stripe、不写库，
 *   因此演练不需要 Stripe 密钥（可用只读库连接）。
 * - 写入才要求 sk_live_ / rk_live_ 密钥；目标库名必须与 BILLING_SYNC_DATABASE_CONFIRM 一致，防止写错库：
 *   连接串里库名有歧义（路径与 database 参数冲突、重复或别名参数、百分号编码）直接拒绝，连上后再用 current_database()
 *   核实实际连接的库，核实前不打印清单、不构造 Stripe 客户端、不写库。
 * - 每个目录项在库里必须有且仅有一条 Stripe 价格记录（先跑 billing:seed）；缺失或重复时演练标明，写入在首次 Stripe 请求前退出。
 * - 重跑幂等：已映射的价格按原 Price ID 核对，不会改指向；本地还是占位时按查找键或商品与本地标识找回 Stripe 上已建的价格
 *   （在售与已归档都查、逐页查完），幂等记录过期也不会多建；多个候选时停下并打印目录项、候选与手动选定的步骤。
 *   Stripe 上已归档的价格不会被重新标为可售。目录外的价格（含整档移除的套餐）单独标注、不计入新增。
 * - 标准输出与错误输出统一遮挡连接信息（@saas/shared 的 redactConsoleOutput）；库名歧义只给固定提示。
 * - 只读显式注入的进程环境（不读 .env.local），生产密钥不落盘。
 * 在正式账户第一次写入前，先把演练输出给使用者确认（会在 live 账户创建对象）。
 */
export const AMBIGUOUS_DATABASE =
  'Ambiguous billing database name in the URL: write the database name only in the URL path, with no database or dbname parameter and no percent-encoding'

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
  // 与驱动实际连接的库名一致（packages/db/test-database.ts 的规则）：路径与 database 参数冲突、重复或别名参数、编码路径都拒绝
  // 只给固定提示：测试库规则的报错会带出参数原文（可能是误填的另一条连接串及口令）
  let database: string
  try {
    database = databaseName(connectionString)
  } catch {
    throw new Error(AMBIGUOUS_DATABASE)
  }
  if (!database || env.BILLING_SYNC_DATABASE_CONFIRM !== database)
    throw new Error('BILLING_SYNC_DATABASE_CONFIRM must match the target database name')
  return apply
    ? { apply: true as const, secretKey: secretKey as string, connectionString, database }
    : { apply: false as const, connectionString, database }
}

export interface LiveSyncRow {
  key: string
  currency: string
  amount: number
  mapping: string
  /** 订阅周期；积分包为 null */
  interval: string | null
}

/**
 * 只把格式确定的价格编号原样打印：Stripe Price ID（price_ 开头）与本地占位（unsynced:<提供方>:<编号>）；
 * 其他内容（误填的连接串、带引号的文本等）一律不回显，打印固定标记，遮挡只作为第二道防线。
 */
export const UNRECOGNIZED_PRICE_ID = '[unrecognized price id]'

export function shownMapping(mapping: string): string {
  return /^price_[A-Za-z0-9_]{1,255}$/.test(mapping) ||
    /^unsynced:[a-z]+:[A-Za-z0-9-]{1,64}$/.test(mapping)
    ? mapping
    : UNRECOGNIZED_PRICE_ID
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

/**
 * 演练清单与写入前检查（只用数据库数据，不调用 Stripe）：
 * - 库里每条 Stripe 价格：目录内的列出 Price ID 或「unsynced」，目录外的（含整档移除或无价套餐的旧占位）标注为历史、不计入新增；
 * - 反向核对每个目录项有且仅有一条记录：缺失或重复写进 problems，写入入口据此在首次 Stripe 请求前退出。
 */
export function describeLiveSync(
  rows: readonly LiveSyncRow[],
  catalog: ReadonlySet<string> = catalogTuples(),
): { lines: string[]; problems: string[] } {
  const unsynced = (row: LiveSyncRow) => row.mapping.startsWith('unsynced:')
  const inCatalog = (row: LiveSyncRow) => catalog.has(tupleKey(row))
  const pending = rows.filter((row) => unsynced(row) && inCatalog(row))
  // 先校验整体格式再分支：格式不对的占位（如 unsynced:stripe:bad id）同样只打固定标记
  const status = (row: LiveSyncRow) => {
    const shown = shownMapping(row.mapping)
    if (!inCatalog(row)) return `${shown} (not in catalog, historical, ignored)`
    if (shown === UNRECOGNIZED_PRICE_ID) return shown
    return unsynced(row) ? 'unsynced' : shown
  }
  const problems: string[] = []
  for (const tuple of catalog) {
    const count = rows.filter((row) => tupleKey(row) === tuple).length
    const [key, currency, amount, interval] = tuple.split('|')
    const name = `${key} ${currency} ${amount}${interval ? ` /${interval}` : ''}`
    if (count === 0) problems.push(`Missing catalog price ${name}: run billing:seed first`)
    if (count > 1) problems.push(`Duplicate catalog price ${name}: ${count} rows, keep exactly one`)
  }
  return {
    lines: [
      ...rows.map((row) => `${label(row)} ${status(row)}`),
      `Would create ${pending.length} live Stripe prices:`,
      ...pending.map((row) => `  + ${label(row)}`),
      ...problems.map((problem) => `! ${problem}`),
    ],
    problems,
  }
}

type LiveSyncConfig = ReturnType<typeof liveSyncConfig>
interface LiveSyncDeps {
  connect: (connectionString: string) => ReturnType<typeof createDb>
  provider: typeof createStripeProvider
  log: (line: string) => void
}

/** 先核实实际连接的库，再列清单；写入前确认目录完整，再构造 Stripe 客户端 */
export async function runLiveSync(
  config: LiveSyncConfig,
  deps: LiveSyncDeps = {
    connect: (connectionString) => createDb({ connectionString }),
    provider: createStripeProvider,
    log: (line) => console.log(line),
  },
) {
  const db = deps.connect(config.connectionString)
  try {
    const [connected] = await db.$client<
      { current: string }[]
    >`select current_database() as current`
    if (connected?.current !== config.database)
      throw new LiveSyncError('Connected database does not match BILLING_SYNC_DATABASE_CONFIRM')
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
      .where(eq(planPrice.provider, 'stripe'))
      .orderBy(plan.key, planPrice.currency, planPrice.amount)
    const report = describeLiveSync(rows)
    for (const line of report.lines) deps.log(line)
    if (report.problems.length)
      throw new LiveSyncError('Catalog prices are missing or duplicated; fix them before syncing')
    if (!config.apply) {
      deps.log('Dry run: set BILLING_SYNC_CONFIRM=stripe-live to create live mappings.')
      return
    }
    const stripe = deps.provider({
      secretKey: config.secretKey,
      webhookSecret: '',
      expectedMode: 'live',
    })
    deps.log(`Synced ${await syncCatalog(db, [stripe], deps.log)} live Stripe price mappings.`)
  } finally {
    await db.$client.end()
  }
}

/** 只含固定文本的错误，可以原样打印 */
export class LiveSyncError extends Error {}

/** 命令行收尾：本脚本的固定文本原样打印；目录候选冲突打印处理提示；其他驱动与 Stripe 错误只打印固定文本 */
export function failureLines(error: unknown): string[] {
  if (error instanceof LiveSyncError) return [error.message]
  if (error instanceof CatalogMappingConflictError) return error.instructions()
  return ['Live Stripe sync failed']
}

if (isMain(import.meta.url)) {
  // 所有标准输出与错误输出都过一道连接信息遮挡；未捕获错误也只打印固定文本
  redactConsoleOutput()
  // 只供测试：确认入口确实装上了遮挡（命令行用例经它打印一条虚构连接串，入口少了上一行就会原样露出）
  if (process.env.BILLING_SYNC_REDACTION_PROBE)
    console.log(`redaction probe: ${process.env.BILLING_SYNC_REDACTION_PROBE}`)
  const unexpected = () => {
    console.error('Live Stripe sync failed (unexpected error)')
    process.exit(1)
  }
  process.on('uncaughtException', unexpected)
  process.on('unhandledRejection', unexpected)
  let config: ReturnType<typeof liveSyncConfig>
  try {
    // 校验错误只含固定文本；驱动与 Stripe 错误可能含连接信息或请求细节，不直接打印。
    config = liveSyncConfig()
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Invalid live sync configuration')
    process.exit(1)
  }
  try {
    await runLiveSync(config)
  } catch (error) {
    for (const line of failureLines(error)) console.error(line)
    process.exitCode = 1
  }
}

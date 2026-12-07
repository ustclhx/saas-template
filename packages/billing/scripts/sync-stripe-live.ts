#!/usr/bin/env -S node --experimental-strip-types
import { createDb, plan, planPrice } from '@saas/db'
import { databaseName } from '@saas/db/test-database'
import { redactConsoleOutput } from '@saas/shared'
import { eq } from 'drizzle-orm'
import { isMain } from '../../../scripts/lib/is-main.mjs'
import {
  CatalogArchiveIncompleteError,
  catalogTermsProblems,
  EXAMPLE_CATALOG,
  shownMapping,
  syncCatalog,
  UNRECOGNIZED_PRICE_ID,
} from '../src/catalog.ts'
import { CatalogMappingConflictError, CatalogSyncStepError } from '../src/provider.ts'
import { createStripeProvider } from '../src/stripe/adapter.ts'
import { createStripeClient } from '../src/stripe/client.ts'
import {
  readStripeStatementPrefix,
  subscriptionStatementDescriptor,
} from '../src/stripe/operations.ts'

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
 * - 订阅卡账单站名（template.config.ts 的 billing.statementSuffix）：新建的订阅商品带「账户缩短前缀 后缀」描述，已有商品保持原样，
 *   积分包不带。演练不读 Stripe 账户：目录内价格全部已映射的标保持原样；还有占位价格的标本地无法确认、写入时以远端为准，并按
 *   BILLING_SYNC_STATEMENT_PREFIX（已核对的账户缩短前缀）给出若新建时的描述；描述不合格（5–22 个字符、不含 <>\\'"*）标为问题。
 *   写入只读一次账户前缀，与显式前缀不一致、缺前缀或描述不合格都在首次写请求前退出，核对过的前缀用于整次执行。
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
  // 已核对的账户缩短前缀（可选）：演练据此预览最终描述，写入时与账户实际前缀核对
  const statementPrefix = env.BILLING_SYNC_STATEMENT_PREFIX?.trim() || null
  return apply
    ? {
        apply: true as const,
        secretKey: secretKey as string,
        connectionString,
        database,
        statementPrefix,
      }
    : { apply: false as const, connectionString, database, statementPrefix }
}

export interface LiveSyncRow {
  key: string
  currency: string
  amount: number
  mapping: string
  /** 订阅周期；积分包为 null */
  interval: string | null
  /** 套餐类型（subscription / credit_pack）；只有订阅商品带卡账单描述 */
  type?: string
  /** 本地是否仍在出售 */
  active?: boolean
  /** 套餐是否启用；停用的套餐新价不可售，不会替换旧价 */
  planActive?: boolean
}

/** 本地价格全是占位时：演练不读 Stripe，确认不了商品是否已在 Stripe 上 */
export const UNCONFIRMED =
  'some catalog prices are not mapped locally, cannot confirm locally whether the Stripe product exists; Stripe decides at write time (an existing product is kept as is)'

export interface DescriptorOptions {
  /** template.config.ts 的 billing.statementSuffix；null 表示不设描述 */
  suffix: string | null
  /** 已核对的账户缩短前缀；null 表示演练时未提供 */
  prefix: string | null
}

/**
 * 每个目录内订阅套餐的商品描述：目录内价格全部已映射的套餐不会新建商品，保持原样；
 * 只要还有一条目录内价格是占位，同步就可能新建商品（手工映射的价格可能挂在别的商品编号下，
 * 占位价格仍会去找自己的确定性商品编号），演练只读本地库，确认不了 Stripe 上是否已有商品：
 * 标为「本地无法确认，写入时以远端为准」，只给出「若新建」时的描述（与写入时创建商品用同一个 subscriptionStatementDescriptor），
 * 远端已有的商品写入时保持原样；描述不合格记为问题。
 */
export function describeStatementDescriptors(
  rows: readonly LiveSyncRow[],
  options: DescriptorOptions,
  catalog: ReadonlySet<string> = catalogTuples(),
): { lines: string[]; problems: string[]; newProducts: string[] } {
  if (!options.suffix)
    return {
      lines: ['Statement descriptor: billing.statementSuffix is not set; new products get none.'],
      problems: [],
      newProducts: [],
    }
  const keys = [
    ...new Set(
      rows
        .filter((row) => row.type === 'subscription' && catalog.has(tupleKey(row)))
        .map((row) => row.key),
    ),
  ]
  const lines = [`Statement descriptors for subscription products (suffix "${options.suffix}"):`]
  const problems: string[] = []
  const newProducts: string[] = []
  for (const key of keys) {
    const pending = rows.some(
      (row) => row.key === key && catalog.has(tupleKey(row)) && row.mapping.startsWith('unsynced:'),
    )
    if (!pending) {
      lines.push(`  ${key}: existing product, kept as is`)
      continue
    }
    newProducts.push(key)
    if (!options.prefix) {
      lines.push(
        `  ${key}: ${UNCONFIRMED}; if created it gets a descriptor from the account prefix (no BILLING_SYNC_STATEMENT_PREFIX given)`,
      )
      continue
    }
    try {
      lines.push(
        `  ${key}: ${UNCONFIRMED}; if created: "${subscriptionStatementDescriptor(options.prefix, options.suffix)}"`,
      )
    } catch {
      const problem = `Statement descriptor for ${key} "${options.prefix.trim()} ${options.suffix}" must be 5-22 characters without <>\\'"*`
      lines.push(`  ${key}: ${UNCONFIRMED}; descriptor if created is invalid`)
      problems.push(problem)
    }
  }
  return { lines, problems, newProducts }
}

// 价格编号的显示规则与写入时的提示共用（catalog.ts）
export { shownMapping, UNRECOGNIZED_PRICE_ID } from '../src/catalog.ts'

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
 * - 反向核对每个目录项有且仅有一条记录：缺失或重复写进 problems，写入入口据此在首次 Stripe 请求前退出；
 * - 调价：仍在出售、套餐启用、同套餐同周期同币种却不在目录里的旧价，列为「候选」：只读演练看不到远端状态，
 *   写入时只有新价可售（套餐启用且远端未归档）才先停用本地、再归档远端。
 */
export function describeLiveSync(
  rows: readonly LiveSyncRow[],
  catalog: ReadonlySet<string> = catalogTuples(),
): { lines: string[]; problems: string[] } {
  const unsynced = (row: LiveSyncRow) => row.mapping.startsWith('unsynced:')
  const inCatalog = (row: LiveSyncRow) => catalog.has(tupleKey(row))
  const pending = rows.filter((row) => unsynced(row) && inCatalog(row))
  const slot = (row: Pick<LiveSyncRow, 'key' | 'currency' | 'interval'>) =>
    `${row.key}|${row.currency}|${row.interval ?? ''}`
  const catalogSlots = new Set([...catalog].map((tuple) => tuple.replace(/\|\d+\|/, '|')))
  const sameSlot = (row: LiveSyncRow) =>
    row.planActive !== false && !inCatalog(row) && catalogSlots.has(slot(row))
  const replaced = rows.filter((row) => row.active === true && sameSlot(row))
  // 本地已停用、远端可能仍在售的旧价：写入时同样会读远端状态，在售才归档（上次归档失败或被中断时补上）
  const recheck = rows.filter(
    (row) => row.active === false && sameSlot(row) && /^price_/.test(shownMapping(row.mapping)),
  )
  // 先校验整体格式再分支：格式不对的占位（如 unsynced:stripe:bad id）同样只打固定标记
  const status = (row: LiveSyncRow) => {
    const shown = shownMapping(row.mapping)
    if (replaced.includes(row))
      return `${shown} (replacement candidate; stops selling only if the new price is sellable at write time)`
    if (recheck.includes(row))
      return `${shown} (inactive here; re-checked on Stripe at write time and archived if still active)`
    if (!inCatalog(row)) return `${shown} (not in catalog, historical, ignored)`
    if (shown === UNRECOGNIZED_PRICE_ID) return shown
    if (unsynced(row)) return 'unsynced'
    // 已映射却没在卖（回滚到旧价、或回滚后再调价的目标价）：同步只在平台仍可售时才切换到它
    if (row.active === false)
      return `${shown} (mapped but not on sale here; switched to only if the provider still sells it — when rolling back, re-enable it on the provider first)`
    return shown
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
      `Would retire up to ${replaced.length} replaced prices (candidates: only when the new price is sellable at write time; local sale stops first, then the Stripe price is archived with its ID kept; existing subscriptions keep renewing):`,
      ...replaced.map((row) => `  - ${label(row)} ${shownMapping(row.mapping)}`),
      `Would re-check ${recheck.length} inactive replaced prices on Stripe (archived only if still active there):`,
      ...recheck.map((row) => `  ? ${label(row)} ${shownMapping(row.mapping)}`),
      ...problems.map((problem) => `! ${problem}`),
    ],
    problems,
  }
}

type LiveSyncConfig = ReturnType<typeof liveSyncConfig>
interface LiveSyncDeps {
  connect: (connectionString: string) => ReturnType<typeof createDb>
  provider: typeof createStripeProvider
  /** 只读 Stripe 账户的有效缩短前缀 */
  accountPrefix: (secretKey: string) => Promise<string | null>
  log: (line: string) => void
}

const readAccountPrefix = (secretKey: string) =>
  readStripeStatementPrefix(createStripeClient(secretKey))

/** 先核实实际连接的库，再列清单；写入前确认目录完整，再构造 Stripe 客户端 */
export async function runLiveSync(
  config: LiveSyncConfig,
  statementSuffix: string | null,
  deps: LiveSyncDeps = {
    connect: (connectionString) => createDb({ connectionString }),
    provider: createStripeProvider,
    accountPrefix: readAccountPrefix,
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
        type: plan.type,
        active: planPrice.active,
        planActive: plan.active,
      })
      .from(planPrice)
      .innerJoin(plan, eq(plan.id, planPrice.planId))
      .where(eq(planPrice.provider, 'stripe'))
      .orderBy(plan.key, planPrice.currency, planPrice.amount)
    const report = describeLiveSync(rows)
    for (const line of report.lines) deps.log(line)
    const descriptors = describeStatementDescriptors(rows, {
      suffix: statementSuffix,
      prefix: config.statementPrefix,
    })
    for (const line of descriptors.lines) deps.log(line)
    for (const problem of descriptors.problems) deps.log(`! ${problem}`)
    if (report.problems.length)
      throw new LiveSyncError('Catalog prices are missing or duplicated; fix them before syncing')
    if (descriptors.problems.length)
      throw new LiveSyncError(
        'Statement descriptor is invalid; shorten billing.statementSuffix before syncing',
      )
    // 套餐已有同步过的价格时只许改金额：积分、有效期、续存或类型变了就停下（演练同样标出）
    const termProblems = await catalogTermsProblems(db)
    for (const problem of termProblems) deps.log(`! ${problem}`)
    if (termProblems.length)
      throw new LiveSyncError(
        'Plan terms changed on plans with synced prices; repricing may only change amounts, create a new plan to change credits',
      )
    if (!config.apply) {
      deps.log('Dry run: set BILLING_SYNC_CONFIRM=stripe-live to create live mappings.')
      return
    }
    // 只要可能新建订阅商品（任一目录内订阅价格还是占位），就在任何 Stripe 写请求和库写入前只读一次账户前缀：
    // 与演练时核对过的前缀不一致、缺前缀或描述不合格都在这里退出；核对通过的前缀交给适配器，整次执行只用它
    let confirmedPrefix: string | null = null
    if (statementSuffix && descriptors.newProducts.length) {
      const actual = await deps.accountPrefix(config.secretKey)
      if (!actual)
        throw new LiveSyncError(
          'Stripe account has no statement descriptor or shortened prefix; set it in the Stripe Dashboard or set billing.statementSuffix to null',
        )
      if (config.statementPrefix && config.statementPrefix !== actual)
        throw new LiveSyncError(
          `BILLING_SYNC_STATEMENT_PREFIX "${config.statementPrefix}" does not match the Stripe account prefix "${actual}"; rerun the dry run with the account prefix`,
        )
      const checked = describeStatementDescriptors(rows, {
        suffix: statementSuffix,
        prefix: actual,
      })
      if (checked.problems.length)
        throw new LiveSyncError(
          'Statement descriptor is invalid; shorten billing.statementSuffix before syncing',
        )
      for (const line of checked.lines) deps.log(line)
      confirmedPrefix = actual
    }
    const stripe = deps.provider({
      secretKey: config.secretKey,
      webhookSecret: '',
      expectedMode: 'live',
      // 后缀只和已确认的前缀一起交给适配器：适配器在正式同步里不会自己读账户
      statementSuffix: confirmedPrefix ? statementSuffix : null,
      statementPrefix: confirmedPrefix,
    })
    deps.log(`Synced ${await syncCatalog(db, [stripe], deps.log)} live Stripe price mappings.`)
  } finally {
    await db.$client.end()
  }
}

/** 只含固定文本的错误，可以原样打印 */
export class LiveSyncError extends Error {}

/** 命令行收尾：本脚本的固定文本原样打印；目录候选冲突打印处理提示；同步某一步请求失败打印步骤和对象；其他驱动与 Stripe 错误只打印固定文本 */
export function failureLines(error: unknown): string[] {
  if (error instanceof LiveSyncError) return [error.message]
  if (error instanceof CatalogMappingConflictError) return error.instructions()
  // 某一步 Stripe 请求失败：打印步骤、目录项、对象编号和错误码（不含 Stripe 返回的说明文字）
  if (error instanceof CatalogSyncStepError) return error.instructions()
  // 本地已切换、部分旧价没能归档：消息只含固定文本和数量，提示重跑
  if (error instanceof CatalogArchiveIncompleteError) return [error.message]
  return ['Live Stripe sync failed']
}

/**
 * 命令行入口：先给全部标准输出与错误输出装上连接信息遮挡，未捕获错误也只打印固定文本。
 * afterGuard 只供测试包装入口（scripts/test/）在遮挡装好后打印探针，正式入口不传。
 */
export async function main(options: { afterGuard?: () => void } = {}) {
  redactConsoleOutput()
  options.afterGuard?.()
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
    // 卡账单站名后缀取根配置（与测试模式的 billing:sync 一致）
    const { default: templateConfig } = await import('../../../template.config.ts')
    await runLiveSync(config, templateConfig.billing.statementSuffix)
  } catch (error) {
    for (const line of failureLines(error)) console.error(line)
    process.exitCode = 1
  }
}

if (isMain(import.meta.url)) await main()

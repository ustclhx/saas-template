import {
  creditDebt,
  creditGrant,
  creditHold,
  creditLedger,
  type Database,
  organization,
  payment,
  planPrice,
} from '@saas/db'
import { and, desc, eq, inArray, lt, or, sql } from 'drizzle-orm'
import {
  type CreditsExecutor,
  type CreditsTransaction,
  lockWorkspaceCredits,
  withCreditsTransaction,
} from './index.ts'

export interface CreditCursor {
  /** Exact PostgreSQL timestamp, including microseconds, to avoid dropping tied rows. */
  createdAt: string
  id: string
}

export interface CreditPageInput {
  limit?: number
  cursor?: CreditCursor
}

function validatePage(input: CreditPageInput) {
  const limit = input.limit ?? 50
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new RangeError('Credit page limit must be an integer between 1 and 100')
  }
  if (
    input.cursor &&
    (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/.test(input.cursor.createdAt) ||
      !Number.isFinite(Date.parse(input.cursor.createdAt)) ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.cursor.id))
  ) {
    throw new RangeError('Invalid credit page cursor')
  }
  return limit
}

/** A single statement gives available/held/debt a consistent read snapshot. */
export async function getCreditBalance(
  db: CreditsExecutor,
  workspaceId: string,
  tx?: CreditsTransaction,
) {
  const [balance] = await (tx ?? db)
    .select({
      available: sql<number>`(select coalesce(sum(${creditGrant.remaining}), 0)::float8 from ${creditGrant}
      where ${creditGrant.workspaceId} = ${workspaceId} and ${creditGrant.status} = 'active'
      and (${creditGrant.expiresAt} is null or ${creditGrant.expiresAt} > now()))`,
      held: sql<number>`(select coalesce(sum(${creditHold.amount}), 0)::float8 from ${creditHold}
      where ${creditHold.workspaceId} = ${workspaceId} and ${creditHold.status} = 'held')`,
      debt: sql<number>`(select coalesce(sum(${creditDebt.amount}), 0)::float8 from ${creditDebt}
      where ${creditDebt.workspaceId} = ${workspaceId})`,
    })
    .from(sql`(select 1) as credit_snapshot`)
  if (!balance) throw new Error('Credit balance query returned no row')
  return balance
}

export interface CreditSummary {
  subscription: { total: number; currentPeriod: number }
  purchase: number
  free: { signup: number; daily: number; total: number }
  other: number
  available: number
}

/** One snapshot; remaining already excludes allocations reserved by held credits. */
export async function getCreditSummary(
  db: CreditsExecutor,
  workspaceId: string,
  now?: Date,
  tx?: CreditsTransaction,
): Promise<CreditSummary> {
  // 默认与余额和预扣共用数据库时钟；显式时间只用于周期锚点查询。
  const at = now ? sql`${now.toISOString()}::timestamptz` : sql`now()`
  // UTC interval arithmetic starts at the original payment anchor, preserving Jan 31 -> Feb 28 -> Mar 31.
  const [totals] = await (tx ?? db)
    .select({
      subscriptionTotal: sql<number>`coalesce(sum(${creditGrant.remaining}) filter (where ${creditGrant.source} = 'subscription'), 0)::float8`,
      subscriptionCurrentPeriod: sql<number>`coalesce(sum(${creditGrant.remaining}) filter (where ${creditGrant.source} = 'subscription' and exists (
      select 1 from generate_series(0, case when ${planPrice.interval} = 'year' then 11 else 0 end) as months(n)
      where ${creditGrant.sourceRef} = ${payment.id}::text || ':' || months.n::text
      and ${at} >= ((${payment.periodStart} at time zone 'UTC') + months.n * interval '1 month') at time zone 'UTC'
      and ${at} < least(${payment.periodEnd},
        case when ${planPrice.interval} = 'year' then ((${payment.periodStart} at time zone 'UTC') + (months.n + 1) * interval '1 month') at time zone 'UTC' else ${payment.periodEnd} end)
    )), 0)::float8`,
      purchase: sql<number>`coalesce(sum(${creditGrant.remaining}) filter (where ${creditGrant.source} = 'purchase'), 0)::float8`,
      signup: sql<number>`coalesce(sum(${creditGrant.remaining}) filter (where ${creditGrant.source} = 'signup'), 0)::float8`,
      daily: sql<number>`coalesce(sum(${creditGrant.remaining}) filter (where ${creditGrant.source} = 'daily'), 0)::float8`,
      other: sql<number>`coalesce(sum(${creditGrant.remaining}) filter (where ${creditGrant.source} not in ('subscription', 'purchase', 'signup', 'daily')), 0)::float8`,
      available: sql<number>`coalesce(sum(${creditGrant.remaining}), 0)::float8`,
    })
    .from(creditGrant)
    .leftJoin(
      payment,
      and(eq(payment.id, creditGrant.paymentId), eq(payment.workspaceId, workspaceId)),
    )
    .leftJoin(planPrice, eq(planPrice.id, payment.planPriceId))
    .where(
      and(
        eq(creditGrant.workspaceId, workspaceId),
        eq(creditGrant.status, 'active'),
        or(sql`${creditGrant.expiresAt} is null`, sql`${creditGrant.expiresAt} > ${at}`),
      ),
    )
  if (!totals) throw new Error('Credit summary query returned no row')
  const { subscriptionTotal, subscriptionCurrentPeriod, signup, daily, ...summary } = totals
  return {
    ...summary,
    subscription: { total: subscriptionTotal, currentPeriod: subscriptionCurrentPeriod },
    free: { signup, daily, total: signup + daily },
  }
}

/** All grant statuses are visible as batch history, newest first. */
export async function getCreditBatches(
  db: CreditsExecutor,
  workspaceId: string,
  input: CreditPageInput = {},
  tx?: CreditsTransaction,
) {
  const limit = validatePage(input)
  const cursor = input.cursor
  const rows = await (tx ?? db)
    .select({
      item: creditGrant,
      timestamp: sql<string>`to_char(${creditGrant.createdAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
    })
    .from(creditGrant)
    .where(
      and(
        eq(creditGrant.workspaceId, workspaceId),
        cursor
          ? or(
              lt(creditGrant.createdAt, sql`${cursor.createdAt}::timestamptz`),
              and(
                eq(creditGrant.createdAt, sql`${cursor.createdAt}::timestamptz`),
                lt(creditGrant.id, cursor.id),
              ),
            )
          : undefined,
      ),
    )
    .orderBy(desc(creditGrant.createdAt), desc(creditGrant.id))
    .limit(limit + 1)
  const page = rows.slice(0, limit)
  const last = page.at(-1)
  return {
    items: page.map((row) => row.item),
    nextCursor:
      rows.length > limit && last ? { createdAt: last.timestamp, id: last.item.id } : null,
  }
}

/** Member callers must supply their authenticated userId; never accept another user's ID. */
export async function getCreditLedger(
  db: CreditsExecutor,
  workspaceId: string,
  input: CreditPageInput & { userId?: string; offset?: number } = {},
  tx?: CreditsTransaction,
) {
  const limit = validatePage(input)
  const { cursor, offset = 0 } = input
  if (!Number.isSafeInteger(offset) || offset < 0 || (cursor && offset !== 0)) {
    throw new RangeError(
      'Credit ledger offset must be a non-negative integer and cannot be combined with a cursor',
    )
  }
  const rows = await (tx ?? db)
    .select({
      item: creditLedger,
      timestamp: sql<string>`to_char(${creditLedger.createdAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
    })
    .from(creditLedger)
    .where(
      and(
        eq(creditLedger.workspaceId, workspaceId),
        input.userId === undefined ? undefined : eq(creditLedger.userId, input.userId),
        cursor
          ? or(
              lt(creditLedger.createdAt, sql`${cursor.createdAt}::timestamptz`),
              and(
                eq(creditLedger.createdAt, sql`${cursor.createdAt}::timestamptz`),
                lt(creditLedger.id, cursor.id),
              ),
            )
          : undefined,
      ),
    )
    .orderBy(desc(creditLedger.createdAt), desc(creditLedger.id))
    .limit(limit + 1)
    .offset(offset)
  const page = rows.slice(0, limit)
  const last = page.at(-1)
  return {
    items: page.map((row) => row.item),
    nextCursor:
      rows.length > limit && last ? { createdAt: last.timestamp, id: last.item.id } : null,
  }
}

/**
 * Accounting includes ALL active remaining, even elapsed grants awaiting expiry.
 * Spendable getCreditBalance excludes those rows. Reading must not manufacture a
 * mismatch before the expiry mutation has appended its matching ledger entry.
 */
export async function reconcileWorkspaceCredits(
  db: CreditsExecutor,
  workspaceId: string,
  tx?: CreditsTransaction,
) {
  return withCreditsTransaction(db, tx, async (tx) => {
    await lockWorkspaceCredits(tx, workspaceId)
    const [snapshot] = await tx
      .select({
        ledgerTotal: sql<number>`(select coalesce(sum(${creditLedger.delta}), 0)::float8 from ${creditLedger}
        where ${creditLedger.workspaceId} = ${workspaceId})`,
        activeRemaining: sql<number>`(select coalesce(sum(${creditGrant.remaining}), 0)::float8 from ${creditGrant}
        where ${creditGrant.workspaceId} = ${workspaceId} and ${creditGrant.status} = 'active')`,
        held: sql<number>`(select coalesce(sum(${creditHold.amount}), 0)::float8 from ${creditHold}
        where ${creditHold.workspaceId} = ${workspaceId} and ${creditHold.status} = 'held')`,
        debt: sql<number>`(select coalesce(sum(${creditDebt.amount}), 0)::float8 from ${creditDebt}
        where ${creditDebt.workspaceId} = ${workspaceId})`,
      })
      .from(sql`(select 1) as credit_snapshot`)
    if (!snapshot) throw new Error('Credit reconciliation query returned no row')
    const expectedTotal = snapshot.activeRemaining + snapshot.held - snapshot.debt
    const difference = snapshot.ledgerTotal - expectedTotal
    return { ...snapshot, expectedTotal, difference, consistent: difference === 0 }
  })
}

export interface CreditDifference {
  workspaceId: string
  ledgerTotal: number
  activeRemaining: number
  held: number
  debt: number
  /** 流水合计 −（有效批次剩余 + 预扣中 − 欠费），与 reconcileWorkspaceCredits 的 difference 相同 */
  difference: number
}

/**
 * 一次查完全部空间的积分差异，只返回有差异的空间（bound-daily-billing-jobs 决策 2）。口径与
 * reconcileWorkspaceCredits 逐项相同，含已到期但还没处理的有效批次和已软删的空间。
 * 不加锁也不误报：每次积分变动在一个事务里同时写余额和流水，同一快照要么都看到、要么都看不到。
 * 调用方必须传无缓存的业务连接；workspaceIds 仅供测试限定范围。
 */
export async function findCreditDifferences(
  db: Database,
  options: { workspaceIds?: readonly string[] } = {},
): Promise<{ total: number; differences: CreditDifference[] }> {
  const { workspaceIds } = options
  const scope = !workspaceIds
    ? undefined
    : workspaceIds.length
      ? inArray(organization.id, [...workspaceIds])
      : sql`false`
  return db.transaction(
    async (tx) => {
      const [count] = await tx
        .select({ total: sql<number>`count(*)::int` })
        .from(organization)
        .where(scope)
      const rows = await tx.execute<CreditDifference & Record<string, unknown>>(sql`
        with ledger as (
          select ${creditLedger.workspaceId} as workspace_id, sum(${creditLedger.delta}) as total
          from ${creditLedger} group by 1
        ), active as (
          select ${creditGrant.workspaceId} as workspace_id, sum(${creditGrant.remaining}) as total
          from ${creditGrant} where ${creditGrant.status} = 'active' group by 1
        ), held as (
          select ${creditHold.workspaceId} as workspace_id, sum(${creditHold.amount}) as total
          from ${creditHold} where ${creditHold.status} = 'held' group by 1
        ), totals as (
          select ${organization.id} as workspace_id, coalesce(ledger.total, 0) as ledger,
            coalesce(active.total, 0) as active, coalesce(held.total, 0) as held,
            coalesce(${creditDebt.amount}, 0) as debt
          from ${organization}
            left join ledger on ledger.workspace_id = ${organization.id}
            left join active on active.workspace_id = ${organization.id}
            left join held on held.workspace_id = ${organization.id}
            left join ${creditDebt} on ${creditDebt.workspaceId} = ${organization.id}
          where ${scope ?? sql`true`}
        )
        select workspace_id as "workspaceId", ledger::float8 as "ledgerTotal",
          active::float8 as "activeRemaining", held::float8 as held, debt::float8 as debt,
          (ledger - (active + held - debt))::float8 as difference
        from totals where ledger <> active + held - debt order by workspace_id`)
      return { total: count?.total ?? 0, differences: [...rows] }
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  )
}

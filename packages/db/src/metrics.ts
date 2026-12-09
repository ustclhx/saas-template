import type { Sql, TransactionSql } from 'postgres'

/** 连接或事务内的查询函数 */
export type MetricsSql = Sql | TransactionSql

/**
 * 付款人口径（admin-charts-console 决策 1），每日汇总与后台概况共用，只写这一处：
 * 只算净实付（金额大于已退金额）的付款；一次性购买按下单用户，订阅付款按空间现任所有者
 * （多个所有者时取最早加入的一位）。已知限制：付款没有记录入账时的所有者，空间转让后，
 * 转让前的付款按新所有者统计。返回 (payer, paid_at) 子查询片段，须用同一个 sql 实例嵌入。
 */
export function netPayers(sql: MetricsSql) {
  return sql`
    select p.paid_at, coalesce(pu.user_id, (
      select m.user_id from member m where m.organization_id = p.workspace_id and m.role = 'owner'
      order by m.created_at, m.id limit 1)) as payer
    from payment p left join purchase pu on pu.id = p.purchase_id
    where p.amount > p.refunded_amount`
}

/** 区间 [start, end) 内有净实付的去重用户数；区间人数不能把每天的人数相加 */
export async function countPayingUsers(sql: MetricsSql, start: Date, end: Date): Promise<number> {
  const [row] = await sql<{ count: number }[]>`
    select count(distinct x.payer)::int as count from (${netPayers(sql)}
      and p.paid_at >= ${start.toISOString()} and p.paid_at < ${end.toISOString()}) x`
  return row?.count ?? 0
}

/**
 * 区间 [start, end) 内按 UTC 日或 ISO 周（周一起）分桶的去重付款人数；键为桶的起始日 YYYY-MM-DD。
 * 首尾不满一周的桶按自然周归并，由调用方截取实际起止日期。
 */
export async function countPayingUsersByBucket(
  sql: MetricsSql,
  start: Date,
  end: Date,
  unit: 'day' | 'week',
): Promise<Map<string, number>> {
  const rows = await sql<{ bucket: string; count: number }[]>`
    select to_char(date_trunc(${unit}, x.paid_at at time zone 'UTC'), 'YYYY-MM-DD') as bucket,
      count(distinct x.payer)::int as count
    from (${netPayers(sql)}
      and p.paid_at >= ${start.toISOString()} and p.paid_at < ${end.toISOString()}) x
    group by 1`
  return new Map(rows.map((row) => [row.bucket, row.count]))
}

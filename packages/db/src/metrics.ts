import { sql as drizzleSql, type SQL } from 'drizzle-orm'
import type { PgColumn } from 'drizzle-orm/pg-core'
import type { Sql, TransactionSql } from 'postgres'
import { user } from './schema/auth.ts'

/** 连接或事务内的查询函数 */
export type MetricsSql = Sql | TransactionSql

/*
 * 统计里算哪些人（exclude-test-accounts-from-metrics 决策 2），每日汇总、概况现算、外部统计发送与
 * 衍生项目共用，规则只写在这里：测试账号与当前角色含 admin 的账号不计入，其余（含已注销）计入。
 * 下面三种写法（内存、postgres.js 片段、Drizzle 条件）由 metrics-population.test.ts 对拍。
 */

/** 内存判定：账号是否计入统计；角色为逗号列表时任一项为 admin 即为管理员（与 isPlatformAdmin 一致） */
export function isCountedUser(account: {
  readonly role: string | null | undefined
  readonly testAccount: boolean | null | undefined
}): boolean {
  if (account.testAccount) return false
  return !(account.role ?? '').split(',').some((role) => role.trim() === 'admin')
}

/**
 * 「不计入」的 SQL 条件文本；alias 只能是代码里的常量表别名。先用 like 筛掉绝大多数非管理员，
 * 不逐行拆角色列表（10 万用户时扫描约 64 ms → 7 ms）
 */
const excludedWhere = (alias: string) =>
  `(${alias}.test_account or (coalesce(${alias}.role, '') like '%admin%'
    and 'admin' = any(select btrim(r) from unnest(string_to_array(${alias}.role, ',')) r)))`

/**
 * Drizzle 条件：账号计入统计。衍生项目统计用户（如按注册站点分用户数）一律用它：
 * `db.select({ n: count() }).from(user).where(countedUser())`
 */
export function countedUser(columns: { role: PgColumn; testAccount: PgColumn } = user): SQL {
  return drizzleSql`not (${columns.testAccount} or (coalesce(${columns.role}, '') like '%admin%'
    and 'admin' = any(select btrim(r) from unnest(string_to_array(${columns.role}, ',')) r)))`
}

/** postgres.js 片段：不计入统计的账号（id、created_at），通常只有几十个 */
export function excludedUsers(sql: MetricsSql) {
  return sql`select u.id, u.created_at from "user" u where ${sql.unsafe(excludedWhere('u'))}`
}

/**
 * postgres.js 片段：代表所有者不计入统计的空间 ID。代表所有者：个人空间为 ID 相同的用户（删号后成员行
 * 没了也成立），团队空间为当前最早加入的所有者（与 netPayers 一致）；没有所有者的空间计入。
 * 须嵌在已用 `excludedUsers` 定义了 CTE `x_users` 的查询里。
 */
export function excludedWorkspaces(sql: MetricsSql) {
  return sql`
    select o.id from organization o where o.is_personal and o.id in (select id from x_users)
    union
    select m.organization_id from member m join organization o on o.id = m.organization_id and not o.is_personal
    where m.role = 'owner' and m.user_id in (select id from x_users)
      and not exists (select 1 from member e where e.organization_id = m.organization_id and e.role = 'owner'
        and (e.created_at, e.id) < (m.created_at, m.id))`
}

/**
 * 统计查询的公共 CTE：`x_users`（不计入的账号）与 `x_workspaces`（代表所有者不计入的空间）。
 * 用法：sql`with ${populationCtes(sql)}, … select … where t.user_id not in (select id from x_users)`
 */
export function populationCtes(sql: MetricsSql) {
  return sql`x_users as materialized (${excludedUsers(sql)}),
    x_workspaces as materialized (${excludedWorkspaces(sql)})`
}

/**
 * 区间 [from, to] 每个 UTC 日的不计入名单摘要：当天结束前注册、当前不计入的账号 ID 排序拼接取 md5。
 * 标记旧账号只改变其注册日及以后的摘要；新注册的测试账号不让更早的日子过期（决策 3）。
 */
export async function populationDigests(
  sql: MetricsSql,
  from: string,
  to: string,
): Promise<Map<string, string>> {
  const rows = await sql<{ day: string; digest: string }[]>`
    with x as materialized (${excludedUsers(sql)})
    select to_char(g.d, 'YYYY-MM-DD') as day,
      md5(coalesce((select string_agg(x.id::text, ',' order by x.id) from x
        where x.created_at < (g.d + interval '1 day') at time zone 'UTC'), '')) as digest
    from generate_series(${from}::timestamp, ${to}::timestamp, interval '1 day') as g(d)`
  return new Map(rows.map((row) => [row.day, row.digest]))
}

/**
 * 付款不计入统计：一次性购买看下单用户，订阅付款看空间的代表所有者（决策 2）。
 * 须在定义了 `populationCtes` 的查询里使用；p 为 payment，pu 为 left join 的 purchase。
 */
export function paymentExcluded(sql: MetricsSql) {
  return sql`(case when p.purchase_id is not null then pu.user_id in (select id from x_users)
    else p.workspace_id in (select id from x_workspaces) end)`
}

/**
 * 付款人口径（admin-charts-console 决策 1），每日汇总与后台概况共用，只写这一处：
 * 只算净实付（金额大于已退金额）的付款；一次性购买按下单用户，订阅付款按空间现任所有者
 * （多个所有者时取最早加入的一位）。不计入统计的付款人（测试账号、管理员）不算。已知限制：付款没有
 * 记录入账时的所有者，空间转让后，转让前的付款按新所有者统计。返回 (payer, paid_at) 子查询片段，
 * 须用同一个 sql 实例嵌入；片段自带名单 CTE，调用方可在末尾追加 `and …` 条件。
 */
export function netPayers(sql: MetricsSql) {
  return sql`
    with ${populationCtes(sql)}
    select p.paid_at, coalesce(pu.user_id, (
      select m.user_id from member m where m.organization_id = p.workspace_id and m.role = 'owner'
      order by m.created_at, m.id limit 1)) as payer
    from payment p left join purchase pu on pu.id = p.purchase_id
    where p.amount > p.refunded_amount and not ${paymentExcluded(sql)}`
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

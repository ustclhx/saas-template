import { sql as drizzleSql, type SQL } from 'drizzle-orm'
import type { PgColumn } from 'drizzle-orm/pg-core'
import type { Sql, TransactionSql } from 'postgres'
import { user } from './schema/auth.ts'

/** 连接或事务内的查询函数 */
export type MetricsSql = Sql | TransactionSql

/**
 * 分站统计的归属范围：
 * - 省略：部署全量（与单站口径完全一致）；
 * - `kind: 'site'`：归属指定已配置站点（`site = siteId`）；
 * - `kind: 'unassigned'`：未归属历史行（`site IS NULL` 或不在 `knownSites` 中）。
 */
export type SiteMetricScope =
  | { readonly kind: 'site'; readonly siteId: string }
  | { readonly kind: 'unassigned'; readonly knownSites: readonly string[] }

/**
 * 生成站点列的 SQL 过滤条件；`column` 只能是代码里的常量列引用（如 `u.site`、`o.site`）。
 */
export function siteCondition(sql: MetricsSql, column: string, siteFilter: SiteMetricScope) {
  const col = sql.unsafe(column)
  if (siteFilter.kind === 'site') return sql`${col} = ${siteFilter.siteId}`
  if (siteFilter.knownSites.length === 0) return sql`true`
  return sql`(${col} is null or ${col} not in ${sql([...siteFilter.knownSites])})`
}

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
 * JavaScript `trim()` 去掉的全部空白字符，写成 SQL 字面量：`btrim` 默认只去普通空格，角色或邮箱里夹着
 * 制表符、不换行空格时会与后台权限、注册时的判定不一致（对拍见 metrics-population.test.ts）
 */
export const SQL_TRIM_CHARS =
  "E' \\t\\n\\x0b\\f\\r\\u00a0\\u1680\\u2000\\u2001\\u2002\\u2003\\u2004\\u2005\\u2006\\u2007\\u2008\\u2009\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff'"

/**
 * 角色列表含 admin 的 SQL 条件文本；role 只能是代码里的常量列引用。先用 like 筛掉绝大多数非管理员，
 * 不逐行拆角色列表（10 万用户时扫描约 64 ms → 7 ms）
 */
const adminRole = (role: string) => `(coalesce(${role}, '') like '%admin%'
    and 'admin' = any(select btrim(r, ${SQL_TRIM_CHARS}) from unnest(string_to_array(${role}, ',')) r))`

/**
 * Drizzle 条件：账号计入统计。衍生项目统计用户（如按注册站点分用户数）一律用它：
 * `db.select({ n: count() }).from(user).where(countedUser())`
 */
export function countedUser(columns: { role: PgColumn; testAccount: PgColumn } = user): SQL {
  return drizzleSql`not (${columns.testAccount} or (coalesce(${columns.role}, '') like '%admin%'
    and 'admin' = any(select btrim(r, ${drizzleSql.raw(SQL_TRIM_CHARS)}) from unnest(string_to_array(${columns.role}, ',')) r)))`
}

/**
 * Drizzle 条件：邮箱的域名等于 domain 或是它的子域，不看 `@` 之前的部分。域名的写法与注册时自动标记
 * 的 `normalizeEmailDomain`（@saas/config）一致；domain 须已用它规范化。
 */
export function emailInDomain(email: PgColumn, domain: string): SQL {
  const normalized = drizzleSql`regexp_replace(lower(btrim(substring(${email} from '@([^@]*)$'),
    ${drizzleSql.raw(SQL_TRIM_CHARS)})), '\\.$', '')`
  return drizzleSql`('.' || ${normalized}) like ${`%.${domain.replace(/[\\%_]/g, '\\$&')}`}`
}

/** postgres.js 片段：不计入统计的账号（id、created_at），通常只有几十个 */
export function excludedUsers(sql: MetricsSql, siteFilter?: SiteMetricScope) {
  if (!siteFilter) {
    return sql`select u.id, u.created_at from "user" u where u.test_account or ${sql.unsafe(adminRole('u.role'))}`
  }
  return sql`select u.id, u.created_at from "user" u
    where (u.test_account or ${sql.unsafe(adminRole('u.role'))})
      and ${siteCondition(sql, 'u.site', siteFilter)}`
}

/**
 * 标量子查询：空间的代表所有者，只写这一处，付款人、剔除条件与外部统计归因都用它。个人空间为 ID 相同的
 * 用户（注销后成员行没了也认得出），团队空间为当前最早加入的所有者（同时加入按成员行 ID）；
 * 团队没有所有者时为空，这时空间与付款照常计入，只是认不出付款人。
 * workspaceId 只能是代码里的常量列引用，如 `p.workspace_id`。
 */
export function workspaceOwner(sql: MetricsSql, workspaceId: string) {
  const id = sql.unsafe(workspaceId)
  return sql`coalesce(
    (select pu_.id from organization po join "user" pu_ on pu_.id = po.id where po.id = ${id} and po.is_personal),
    (select om.user_id from member om where om.organization_id = ${id} and om.role = 'owner'
      order by om.created_at, om.id limit 1))`
}

/**
 * postgres.js 片段：代表所有者不计入统计的空间 ID。先取不计入账号自己的个人空间和当所有者的空间，
 * 再用 workspaceOwner 核对，不逐个空间算代表所有者。须嵌在已用 `excludedUsers` 定义了 CTE `x_users` 的查询里。
 */
export function excludedWorkspaces(sql: MetricsSql, siteFilter?: SiteMetricScope) {
  if (!siteFilter) {
    return sql`
      select c.id from (
        select o.id from organization o where o.id in (select id from x_users)
        union
        select m.organization_id from member m where m.role = 'owner' and m.user_id in (select id from x_users)
      ) c where ${workspaceOwner(sql, 'c.id')} in (select id from x_users)`
  }
  return sql`
    select c.id from (
      select o.id from organization o
        where o.id in (select id from x_users) and ${siteCondition(sql, 'o.site', siteFilter)}
      union
      select m.organization_id from member m
        join organization o on o.id = m.organization_id
        where m.role = 'owner' and m.user_id in (select id from x_users)
          and ${siteCondition(sql, 'o.site', siteFilter)}
    ) c where ${workspaceOwner(sql, 'c.id')} in (select id from x_users)`
}

/**
 * 统计查询的公共 CTE：`x_users`（不计入的账号）与 `x_workspaces`（代表所有者不计入的空间）。
 * 用法：sql`with ${populationCtes(sql)}, … select … where t.user_id not in (select id from x_users)`
 */
export function populationCtes(sql: MetricsSql, siteFilter?: SiteMetricScope) {
  return sql`x_users as materialized (${excludedUsers(sql, siteFilter)}),
    x_workspaces as materialized (${excludedWorkspaces(sql, siteFilter)})`
}

/**
 * 区间 [from, to] 每个 UTC 日的不计入名单摘要：当天结束前注册、当前不计入的账号 ID 排序拼接取 md5。
 * 标记旧账号只改变其注册日及以后的摘要；新注册的测试账号不让更早的日子过期（决策 3）。
 * 传 `siteFilter` 时按站点独立计算，标 A 站测试账号不让 B 站摘要变化。
 */
export async function populationDigests(
  sql: MetricsSql,
  from: string,
  to: string,
  siteFilter?: SiteMetricScope,
): Promise<Map<string, string>> {
  const rows = await sql<{ day: string; digest: string }[]>`
    with x as materialized (${excludedUsers(sql, siteFilter)})
    select to_char(g.d, 'YYYY-MM-DD') as day,
      md5(coalesce((select string_agg(x.id::text, ',' order by x.id) from x
        where x.created_at < (g.d + interval '1 day') at time zone 'UTC'), '')) as digest
    from generate_series(${from}::timestamp, ${to}::timestamp, interval '1 day') as g(d)`
  return new Map(rows.map((row) => [row.day, row.digest]))
}

/** 付款人：一次性购买为下单用户，订阅付款为空间的代表所有者。p 为 payment，pu 为 left join 的 purchase */
const payerOf = (sql: MetricsSql) =>
  sql`coalesce(pu.user_id, ${workspaceOwner(sql, 'p.workspace_id')})`

/**
 * 一行漏斗数字的校验值：注册人数、激活、付款人数与截止时间。刷新漏斗时和名单摘要一起存进
 * `metrics_daily.funnel_digest`（`<名单摘要>:<校验值>`）；之后任何一项被别的写入（旧版本任务、
 * 中途失败的轮次）改过就对不上，读取方据此判断分子分母出自同一次核实。alias 只能是代码里的常量表别名。
 */
export const funnelCheckText = (alias: string) =>
  `md5(concat_ws('|', ${alias}.registrations, ${alias}.cohort_activated, ${alias}.cohort_paid, extract(epoch from ${alias}.funnel_through)::bigint))`

/**
 * 付款不计入统计，即付款人（payerOf）不计入（决策 2）；x_workspaces 与付款人出自同一份 workspaceOwner。
 * 须在定义了 `populationCtes` 的查询里使用；p 为 payment，pu 为 left join 的 purchase。
 */
export function paymentExcluded(sql: MetricsSql) {
  return sql`(case when pu.user_id is not null then pu.user_id in (select id from x_users)
    else p.workspace_id in (select id from x_workspaces) end)`
}

/**
 * 付款人口径（admin-charts-console 决策 1），每日汇总与后台概况共用，只写这一处：
 * 只算净实付（金额大于已退金额）的付款；付款人见 payerOf。不计入统计的付款人（测试账号、管理员）不算。已知限制：付款没有
 * 记录入账时的所有者，空间转让后，转让前的付款按新所有者统计。返回 (payer, paid_at) 子查询片段，
 * 须用同一个 sql 实例嵌入；片段自带名单 CTE，调用方可在末尾追加 `and …` 条件。
 */
export function netPayers(sql: MetricsSql, siteFilter?: SiteMetricScope) {
  if (!siteFilter) {
    return sql`
      with ${populationCtes(sql)}
      select p.paid_at, ${payerOf(sql)} as payer
      from payment p left join purchase pu on pu.id = p.purchase_id
      where p.amount > p.refunded_amount and not ${paymentExcluded(sql)}`
  }
  return sql`
    with ${populationCtes(sql, siteFilter)}
    select p.paid_at, ${payerOf(sql)} as payer
    from payment p
    join organization o on o.id = p.workspace_id
    left join purchase pu on pu.id = p.purchase_id
    where ${siteCondition(sql, 'o.site', siteFilter)}
      and p.amount > p.refunded_amount and not ${paymentExcluded(sql)}`
}

/** 区间 [start, end) 内有净实付的去重用户数；区间人数不能把每天的人数相加 */
export async function countPayingUsers(
  sql: MetricsSql,
  start: Date,
  end: Date,
  siteFilter?: SiteMetricScope,
): Promise<number> {
  const [row] = await sql<{ count: number }[]>`
    select count(distinct x.payer)::int as count from (${netPayers(sql, siteFilter)}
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
  siteFilter?: SiteMetricScope,
): Promise<Map<string, number>> {
  const rows = await sql<{ bucket: string; count: number }[]>`
    select to_char(date_trunc(${unit}, x.paid_at at time zone 'UTC'), 'YYYY-MM-DD') as bucket,
      count(distinct x.payer)::int as count
    from (${netPayers(sql, siteFilter)}
      and p.paid_at >= ${start.toISOString()} and p.paid_at < ${end.toISOString()}) x
    group by 1`
  return new Map(rows.map((row) => [row.bucket, row.count]))
}

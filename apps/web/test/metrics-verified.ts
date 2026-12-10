import { funnelCheckText, type MetricsSql, populationDigests } from '@saas/db'

/** 种子汇总行写成刚被每日汇总按当前名单算过、漏斗也核实过的样子；否则概况的较上期与漏斗都是缺值 */
export async function markMetricsVerified(sql: MetricsSql, days: readonly string[]) {
  const sorted = [...days].sort()
  const first = sorted[0]
  const last = sorted.at(-1)
  if (!first || !last) return
  const digests = await populationDigests(sql, first, last)
  for (const day of sorted) {
    const digest = digests.get(day) ?? ''
    await sql`update metrics_daily m set population_digest = ${digest},
      funnel_digest = ${digest}::text || ':' || ${sql.unsafe(funnelCheckText('m'))} where m.day = ${day}`
  }
}

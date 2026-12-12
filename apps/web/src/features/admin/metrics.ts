import type { TemplateConfig } from '@saas/config'
import { type Database, metricsDaily, metricsDailySite } from '@saas/db'
import { and, asc, eq, gte, lte } from 'drizzle-orm'
import { z } from 'zod'
import { templateConfig } from '../../server/template-config.ts'
import { adminSiteSchema, optionalAdminSite } from './sites.ts'

export const metricsSearchSchema = z
  .object({
    from: z.iso.date().optional(),
    to: z.iso.date().optional(),
    site: adminSiteSchema.optional(),
  })
  .refine((value) => !value.from || !value.to || value.from <= value.to, {
    message: 'Invalid date range',
  })

export async function readAdminMetrics(
  db: Database,
  input: z.infer<typeof metricsSearchSchema>,
  now = new Date(),
  config: Pick<TemplateConfig, 'sites'> = templateConfig,
) {
  const data = metricsSearchSchema.parse(input)
  const site = optionalAdminSite(data.site, config)
  const to = data.to ?? new Date(now.getTime() - 86_400_000).toISOString().slice(0, 10)
  const from =
    data.from ?? new Date(Date.parse(`${to}T00:00:00Z`) - 6 * 86_400_000).toISOString().slice(0, 10)
  // 看板只读已汇总数据；存量采用区间最后一日，增量求和，成功率按样本加权。
  const rows = site
    ? await db
        .select()
        .from(metricsDailySite)
        .where(
          and(
            eq(metricsDailySite.site, site),
            gte(metricsDailySite.day, from),
            lte(metricsDailySite.day, to),
          ),
        )
        .orderBy(asc(metricsDailySite.day))
    : await db
        .select()
        .from(metricsDaily)
        .where(and(gte(metricsDaily.day, from), lte(metricsDaily.day, to)))
        .orderBy(asc(metricsDaily.day))
  const overageByModel: Record<string, number> = {}
  let registrations = 0,
    creditsConsumed = 0,
    dailyGrantCount = 0,
    dailyGrantCredits = 0,
    overageAbsorbed = 0,
    completed = 0,
    attempts = 0
  for (const row of rows) {
    registrations += row.registrations
    creditsConsumed += row.creditsConsumed
    dailyGrantCount += row.dailyGrantCount
    dailyGrantCredits += row.dailyGrantCredits
    overageAbsorbed += row.overageAbsorbed
    completed += row.textCompleted
    attempts += row.textCompleted + row.textFailed + row.textAborted
    for (const [model, value] of Object.entries(row.overageByModel))
      overageByModel[model] = (overageByModel[model] ?? 0) + value
  }
  const latest = rows.at(-1) ?? null
  // 分母用记付费空间那一刻的空间数：总空间数会随名单重算，和快照相除可能超过 100%。
  // 快照两列为空是旧版本任务新写、还没重算的行，同一次写入的总空间数即分母；付费空间数被旧任务
  // 覆写过（与同次快照记下的不等）时分子分母不是同一次快照，比率为空
  const spaces = !latest
    ? 0
    : latest.snapshotWorkspaces === null && latest.snapshotPaidWorkspaces === null
      ? latest.totalWorkspaces
      : latest.snapshotPaidWorkspaces === latest.paidWorkspaces
        ? (latest.snapshotWorkspaces ?? 0)
        : 0
  return {
    ...(site !== undefined && { site }),
    rows,
    from,
    to,
    latest,
    registrations,
    creditsConsumed,
    dailyGrantCount,
    dailyGrantCredits,
    overageAbsorbed,
    overageByModel,
    successRate: attempts ? completed / attempts : null,
    attempts,
    paidConversion: latest && spaces ? latest.paidWorkspaces / spaces : null,
  }
}

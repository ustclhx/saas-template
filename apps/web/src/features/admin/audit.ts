import { isMultiSite, type TemplateConfig } from '@saas/config'
import { auditLog, type Database, type JsonValue, organization, user } from '@saas/db'
import { and, desc, eq, gte, lt, or, sql } from 'drizzle-orm'
import { z } from 'zod'
import { templateConfig } from '../../server/template-config.ts'
import { ADMIN_MAX_OFFSET, ADMIN_PAGE_SIZE } from './list.ts'
import { adminSiteSchema, optionalAdminSite } from './sites.ts'

export const auditSearchSchema = z
  .object({
    offset: z.number().int().min(0).max(ADMIN_MAX_OFFSET).default(0),
    actor: z.string().max(200).optional(),
    workspaceId: z.uuid().optional(),
    action: z.string().max(200).optional(),
    from: z.iso.date().optional(),
    to: z.iso.date().optional(),
    site: adminSiteSchema.optional(),
  })
  .refine((value) => !value.from || !value.to || value.from <= value.to, {
    message: 'Start date must precede end date',
  })
export type AuditSearch = z.infer<typeof auditSearchSchema>

/** 审计条目的归属站点：优先空间归属站点，其次用户级目标（target_type = 'user'）的所属站点 */
const auditEntrySite = sql<string | null>`coalesce(
  ${organization.site},
  case
    when ${auditLog.targetType} = 'user'
      and ${auditLog.targetId} ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
      then (select "tu"."site" from "user" "tu" where "tu"."id" = ${auditLog.targetId}::uuid)
    else null
  end
)`

/** 操作人可用 ID / 邮箱查询；模拟期间也匹配实际管理员 ID。 */
export async function listAuditLogs(
  db: Database,
  input: AuditSearch & { limit?: number },
  config: Pick<TemplateConfig, 'sites'> = templateConfig,
) {
  const data = auditSearchSchema.parse(input)
  const site = optionalAdminSite(data.site, config)
  const multiSite = isMultiSite(config)
  const limit = input.limit ?? ADMIN_PAGE_SIZE
  const where = and(
    data.actor
      ? or(
          eq(sql`${auditLog.actorUserId}::text`, data.actor),
          eq(user.email, data.actor),
          eq(sql`${auditLog.meta}->>'impersonatedBy'`, data.actor),
        )
      : undefined,
    data.workspaceId ? eq(auditLog.workspaceId, data.workspaceId) : undefined,
    data.action ? eq(auditLog.action, data.action) : undefined,
    data.from ? gte(auditLog.createdAt, new Date(`${data.from}T00:00:00Z`)) : undefined,
    data.to
      ? lt(auditLog.createdAt, new Date(Date.parse(`${data.to}T00:00:00Z`) + 86_400_000))
      : undefined,
    site !== undefined ? eq(auditEntrySite, site) : undefined,
  )
  const rows = await db
    .select({
      log: auditLog,
      actorEmail: user.email,
      ...(multiSite ? { site: auditEntrySite } : {}),
    })
    // biome-ignore lint/plugin: 已通过实时管理员守卫，审计查询允许跨空间筛选。
    .from(auditLog)
    .leftJoin(user, eq(user.id, auditLog.actorUserId))
    .leftJoin(organization, eq(organization.id, auditLog.workspaceId))
    .where(where)
    .orderBy(desc(auditLog.createdAt), desc(auditLog.id))
    .offset(data.offset)
    .limit(limit + 1)
  return {
    rows: rows
      .slice(0, limit)
      .map((row) => ({ ...row, log: { ...row.log, meta: row.log.meta as JsonValue } })),
    hasMore: rows.length > limit,
  }
}

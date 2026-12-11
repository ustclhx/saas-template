import { getCreditBalance, grant, revokeGrant } from '@saas/credits'
import { auditLog, type Database, organization } from '@saas/db'
import { AppError } from '@saas/shared'
import { and, eq, isNull, sql } from 'drizzle-orm'
import { z } from 'zod'
import type { AdminActionScope, AdminTransaction } from './action.ts'

export const creditAdjustmentInput = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('grant'),
    adjustmentId: z.uuid(),
    workspaceId: z.uuid(),
    amount: z.number().int().positive().max(2_147_483_647),
    expiresAt: z.iso.datetime().nullable(),
    reason: z.string().trim().min(1).max(2000),
  }),
  z.object({
    kind: z.literal('revoke'),
    adjustmentId: z.uuid(),
    workspaceId: z.uuid(),
    grantId: z.uuid(),
    reason: z.string().trim().min(1).max(2000),
  }),
])

/** 调整 ID 锁跨空间串行化重试；原始审计绑定参数，失败时积分与审计一起回滚。 */
/**
 * 空间当前可用积分（未过期的有效批次剩余之和）：MCP 积分调整的发起时快照与确认页的实时余额。
 * 只用于展示，执行不以余额变化阻断（调整是增量，且有幂等 adjustmentId）。
 */
export async function adminCreditBalance(
  db: Database | AdminTransaction,
  workspaceId: string,
): Promise<number> {
  return (await getCreditBalance(db, workspaceId)).available
}

export async function adjustAdminCredits(
  { tx, audit }: AdminActionScope,
  data: z.infer<typeof creditAdjustmentInput>,
  options?: {
    /** 传入时在持有 `organization FOR UPDATE` 行锁后复检归属站点，消除复检与写入间的换站竞态 */
    readonly expectedSite?: string | undefined
    /** 在持有空间行锁后、执行增减积分前运行的额外校验（如 revoke 的批次现值复检） */
    readonly beforeApply?: ((tx: AdminTransaction) => Promise<void>) | undefined
  },
) {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`admin-credit:${data.adjustmentId}`}, 0))`,
  )
  const [existing] = await tx
    .select()
    // biome-ignore lint/plugin: Platform-admin adjustment IDs are globally bound to their original workspace and input.
    .from(auditLog)
    .where(and(eq(auditLog.action, 'credits.adjust'), eq(auditLog.targetId, data.adjustmentId)))
  if (existing) {
    const saved = (existing.meta as { input: Record<string, unknown> }).input
    if (!saved || Object.entries(data).some(([key, value]) => saved[key] !== value))
      throw new AppError('ADJUSTMENT_ID_CONFLICT', 'Adjustment ID already used')
    await audit({
      action: 'credits.adjust_replayed',
      targetType: 'credit_adjustment',
      targetId: data.adjustmentId,
      workspaceId: data.workspaceId,
    })
    return { replayed: true }
  }
  // 统一锁顺序：adjustmentId 咨询锁 → organization 行锁（FOR UPDATE）→ 积分批次锁。
  // 持有空间行锁直到积分与审计提交，阻止复检通过后空间并发换站或被删除。
  const [workspace] = await tx
    .select({ id: organization.id, site: organization.site })
    .from(organization)
    .where(and(eq(organization.id, data.workspaceId), isNull(organization.deletedAt)))
    .for('update')
  if (
    !workspace ||
    (options?.expectedSite !== undefined && workspace.site !== options.expectedSite)
  )
    throw new AppError('WORKSPACE_NOT_FOUND', 'Workspace not found', { status: 404 })
  await options?.beforeApply?.(tx)
  const result =
    data.kind === 'grant'
      ? await grant(tx, {
          workspaceId: data.workspaceId,
          source: 'admin',
          sourceRef: data.adjustmentId,
          amount: data.amount,
          expiresAt: data.expiresAt ? new Date(data.expiresAt) : null,
        })
      : await revokeGrant(tx, { workspaceId: data.workspaceId, grantId: data.grantId })
  await audit({
    action: 'credits.adjust',
    targetType: 'credit_adjustment',
    targetId: data.adjustmentId,
    workspaceId: data.workspaceId,
    meta: { input: data, result },
  })
  return { replayed: false }
}

import { getCreditBalance, grant, lockWorkspaceCredits, revokeGrant } from '@saas/credits'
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
    /** 传入时在持有积分空间锁与 `organization FOR SHARE` 后复检归属站点，消除复检与写入间的换站竞态 */
    readonly expectedSite?: string | undefined
    /** 在持有积分空间锁与空间行锁后、执行增减积分前运行的额外校验（如 revoke 的批次现值复检） */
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
  // 统一锁顺序：adjustmentId 咨询锁 → 积分空间锁（lockWorkspaceCredits）→ organization FOR SHARE → 批次行锁。
  // 先取与 grant/hold/capture/revokeGrant 相同的积分空间锁，避免与正常积分写入因外键 FOR KEY SHARE 发生 40P01 死锁；
  // 随后对 organization 取 FOR SHARE，阻止并发换站或软删空间，直到积分与审计同事务提交。
  await lockWorkspaceCredits(tx, data.workspaceId)
  const [workspace] = await tx
    .select({ id: organization.id, site: organization.site })
    .from(organization)
    .where(and(eq(organization.id, data.workspaceId), isNull(organization.deletedAt)))
    .for('share')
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

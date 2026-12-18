import { lockWorkspaceCredits, withCreditsTransaction } from '@saas/credits'
import { type AiTask, aiTask, bulkJobFloorSql, type Database, probeBulkJob } from '@saas/db'
import {
  type BulkJobOutcome,
  bulkJobOutcome,
  bulkJobSkipped,
  checkBulkJobTime,
  cutoffBefore,
} from '@saas/shared/bulk-job'
import { log } from '@saas/shared/log'
import { and, asc, eq, inArray, isNull, type SQL, sql } from 'drizzle-orm'
import { settleMediaTask } from './tasks.ts'

/**
 * 建单后多久仍未启动工作流才算孤立任务。提交请求在 waitUntil 里最多再运行约 30 秒，
 * 宽限期远大于它，回收时原请求不会还在创建同一个实例。
 */
export const MEDIA_ORPHAN_GRACE_MS = 5 * 60_000
/** 每轮最多核对的孤立候选（每条一次工作流实例查询） */
export const MEDIA_ORPHAN_RECLAIM_CAP = 50
/** 工作流没有启动时的失败原因；提交时启动失败与事后确认未启动共用 */
export const MEDIA_WORKFLOW_START_FAILED = {
  code: 'MEDIA_WORKFLOW_START_FAILED',
  message: 'Media task could not start',
} as const

/**
 * 孤立候选的完整资格，全部以数据库时钟判断；定时扫描、幂等重放的预检与加锁复核共用：
 * 排队中且没有任何提交痕迹（执行器取得执行权时会把任务置为 running，见 media-runner），
 * 建单时间不早于下限且已过宽限期，尚未到截止时间（到期的归预扣回收按超时结算）。
 * `clock` 是比较用的数据库时钟：扫描与预检用语句时间 now()；加锁复核用 clock_timestamp()，
 * 因为 now() 是事务开始时间，等锁期间越过截止的任务会被误判为仍未到期。
 */
const orphanEligibleAt = (clock: SQL) =>
  and(
    eq(aiTask.status, 'queued'),
    isNull(aiTask.startedAt),
    isNull(aiTask.providerJobId),
    sql`coalesce(${aiTask.output}->>'submissionAttempted', 'false') <> 'true'`,
    sql`${aiTask.createdAt} >= ${bulkJobFloorSql}`,
    sql`${aiTask.createdAt} <= ${clock} - make_interval(secs => ${MEDIA_ORPHAN_GRACE_MS / 1000})`,
    sql`${aiTask.deadlineAt} > ${clock}`,
  ) as SQL
const orphanEligible = orphanEligibleAt(sql`now()`)

/** 任务此刻是否是孤立候选（按数据库时钟）；还要查工作流实例才能确定 */
export async function mediaTaskOrphanCandidate(
  db: Database,
  ref: { workspaceId: string; taskId: string },
): Promise<boolean> {
  const [row] = await db
    .select({ id: aiTask.id })
    .from(aiTask)
    .where(and(eq(aiTask.id, ref.taskId), eq(aiTask.workspaceId, ref.workspaceId), orphanEligible))
  return Boolean(row)
}

/**
 * 已确认工作流实例不存在后结算孤立任务。与执行器取得执行权互斥：执行器用条件更新把
 * queued 置为 running（行锁），这里在同一行锁下按完整资格复核，谁先拿到行锁谁生效；
 * 复核在取得行锁之后另起语句、以当时的实时时钟为准；不通过（工作流已推进、已取消、已结算或等锁期间
 * 到了截止时间）返回 null。
 */
export function reclaimOrphanedMediaTask(
  db: Database,
  ref: { workspaceId: string; taskId: string },
): Promise<AiTask | null> {
  return withCreditsTransaction(db, undefined, async (tx) => {
    // 与 settleMediaTask 相同的锁顺序：ws → credits → task
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`ws:${ref.workspaceId}`}, 0))`,
    )
    await lockWorkspaceCredits(tx, ref.workspaceId)
    // 先单独取行锁，再另起一条语句复核：FOR UPDATE 的条件在等锁之前就已求值，
    // 等锁期间行没被改动时不会重算，等到的那一刻已越过截止也看不出来
    await tx
      .select({ id: aiTask.id })
      .from(aiTask)
      .where(and(eq(aiTask.id, ref.taskId), eq(aiTask.workspaceId, ref.workspaceId)))
      .for('update')
    const [locked] = await tx
      .select({ id: aiTask.id })
      .from(aiTask)
      .where(
        and(
          eq(aiTask.id, ref.taskId),
          eq(aiTask.workspaceId, ref.workspaceId),
          orphanEligibleAt(sql`clock_timestamp()`),
        ),
      )
    if (!locked) return null
    return settleMediaTask(
      db,
      {
        workspaceId: ref.workspaceId,
        taskId: ref.taskId,
        outcome: 'failed',
        error: MEDIA_WORKFLOW_START_FAILED,
      },
      tx,
    )
  })
}

export interface MediaOrphanReclaimResult {
  /** 确认工作流不存在并已结算的任务数 */
  reclaimed: number
  /** 实例查询失败（超时、权限等）而未处理的任务数 */
  unchecked: number
  guard: BulkJobOutcome
}

/**
 * 定时回收孤立媒体任务：建单与预扣已提交、工作流却没有启动（提交请求在两步之间被中断）。
 * 候选按上次核对时间（任务行的 orphan_checked_at，从未核对的最先）、再按建单时间升序，
 * 每轮限量；取出即记下本轮核对时间，实例一直存在或一直查询失败的任务排到最后，
 * 不会让后面的候选永远轮不到。进度只在任务行上，不依赖缓存。
 * `isMissing` 只有实例明确不存在才返回 true；查询失败与实例存在都不改动任务，也不重新提交。
 */
export async function runMediaOrphanReclaim(
  db: Database,
  isMissing: (instanceId: string) => Promise<boolean>,
  now = new Date(),
  options: {
    cap?: number
    /** 仅供测试：把候选收窄到给定空间（scripts/check-cleanup-scope.mjs 检查） */
    workspaceIds?: readonly string[]
  } = {},
): Promise<MediaOrphanReclaimResult> {
  const cap = options.cap ?? MEDIA_ORPHAN_RECLAIM_CAP
  const { dbNow, outOfRange } = await probeBulkJob(
    db,
    sql`select count(*) from ${aiTask} where ${aiTask.status}='queued' and ${aiTask.startedAt} is null and ${aiTask.createdAt}<${bulkJobFloorSql}`,
  )
  const verdict = checkBulkJobTime({
    appNow: now,
    dbNow,
    cutoffs: [
      { at: cutoffBefore(dbNow, MEDIA_ORPHAN_GRACE_MS), minRetentionMs: MEDIA_ORPHAN_GRACE_MS },
    ],
  })
  if (!verdict.ok)
    return {
      reclaimed: 0,
      unchecked: 0,
      guard: bulkJobSkipped(verdict.reason),
    }
  const { workspaceIds } = options
  const scope = workspaceIds
    ? workspaceIds.length
      ? inArray(aiTask.workspaceId, [...workspaceIds])
      : sql`false`
    : undefined
  const candidates = await db
    .select({
      id: aiTask.id,
      workspaceId: aiTask.workspaceId,
      workflowInstanceId: aiTask.workflowInstanceId,
    })
    .from(aiTask)
    .where(and(orphanEligible, scope))
    .orderBy(sql`${aiTask.orphanCheckedAt} asc nulls first`, asc(aiTask.createdAt), asc(aiTask.id))
    .limit(cap)
  // 先记下核对时间再逐条查：中途失败也不会下一轮反复卡在同一批；不改 updated_at
  if (candidates.length)
    await db
      .update(aiTask)
      .set({ orphanCheckedAt: sql`now()`, updatedAt: sql`${aiTask.updatedAt}` })
      .where(
        inArray(
          aiTask.id,
          candidates.map((candidate) => candidate.id),
        ),
      )
  let reclaimed = 0
  let unchecked = 0
  for (const candidate of candidates) {
    let missing: boolean
    try {
      missing = await isMissing(candidate.workflowInstanceId ?? candidate.id)
    } catch (error) {
      unchecked++
      log.warn('ai.media.orphan_check_failed', {
        taskId: candidate.id,
        errorName: error instanceof Error ? error.name : typeof error,
      })
      continue
    }
    if (!missing) continue
    const settled = await reclaimOrphanedMediaTask(db, {
      workspaceId: candidate.workspaceId,
      taskId: candidate.id,
    })
    if (settled) {
      reclaimed++
      log.info('ai.media.orphan_reclaimed', {
        taskId: candidate.id,
        workspaceId: candidate.workspaceId,
      })
    }
  }
  return {
    reclaimed,
    unchecked,
    guard: bulkJobOutcome({ processed: candidates.length, cap, outOfRange }),
  }
}

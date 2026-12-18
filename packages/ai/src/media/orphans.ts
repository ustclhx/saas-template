import { lockWorkspaceCredits, withCreditsTransaction } from '@saas/credits'
import { type AiTask, aiTask, bulkJobFloorSql, type Database, probeBulkJob } from '@saas/db'
import {
  BULK_JOB_TIME_FLOOR,
  type BulkJobOutcome,
  bulkJobOutcome,
  bulkJobSkipped,
  checkBulkJobTime,
  cutoffBefore,
} from '@saas/shared/bulk-job'
import { log } from '@saas/shared/log'
import { and, asc, eq, gt, gte, inArray, isNull, lte, type SQL, sql } from 'drizzle-orm'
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

/** 排队中且没有任何提交痕迹：工作流从未把它推进过 */
const unstarted = and(
  eq(aiTask.status, 'queued'),
  isNull(aiTask.startedAt),
  isNull(aiTask.providerJobId),
  sql`coalesce(${aiTask.output}->>'submissionAttempted', 'false') <> 'true'`,
) as SQL
const pastGrace = sql`${aiTask.createdAt} <= now() - make_interval(secs => ${MEDIA_ORPHAN_GRACE_MS / 1000})`

/** 任务是否可能是孤立任务（排队中、无提交痕迹、已过宽限期）；还要查工作流实例才能确定 */
export function mediaTaskMaybeOrphaned(task: AiTask, now = new Date()): boolean {
  return (
    task.status === 'queued' &&
    !task.startedAt &&
    !task.providerJobId &&
    task.output?.submissionAttempted !== true &&
    task.createdAt.getTime() <= now.getTime() - MEDIA_ORPHAN_GRACE_MS
  )
}

/**
 * 已确认工作流实例不存在后结算孤立任务：加锁复核仍为无提交痕迹的排队任务且已过宽限期，
 * 才判启动失败并全额释放预扣、发失败通知。状态已变（工作流已推进、已取消或已结算）返回 null。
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
    const [locked] = await tx
      .select({ id: aiTask.id })
      .from(aiTask)
      .where(
        and(
          eq(aiTask.id, ref.taskId),
          eq(aiTask.workspaceId, ref.workspaceId),
          unstarted,
          pastGrace,
        ),
      )
      .for('update')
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
 * 只处理过了宽限期、尚未到截止时间的任务（到期的由预扣回收按超时结算），按建单时间升序、每轮限量。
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
    sql`select count(*) from ${aiTask} where ${unstarted} and ${aiTask.createdAt}<${bulkJobFloorSql}`,
  )
  const cutoff = cutoffBefore(dbNow, MEDIA_ORPHAN_GRACE_MS)
  const verdict = checkBulkJobTime({
    appNow: now,
    dbNow,
    cutoffs: [{ at: cutoff, minRetentionMs: MEDIA_ORPHAN_GRACE_MS }],
  })
  if (!verdict.ok) return { reclaimed: 0, unchecked: 0, guard: bulkJobSkipped(verdict.reason) }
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
    .where(
      and(
        unstarted,
        gte(aiTask.createdAt, BULK_JOB_TIME_FLOOR),
        lte(aiTask.createdAt, cutoff),
        gt(aiTask.deadlineAt, dbNow),
        scope,
      ),
    )
    .orderBy(asc(aiTask.createdAt), asc(aiTask.id))
    .limit(cap)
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

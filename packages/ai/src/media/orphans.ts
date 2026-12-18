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
import { and, asc, eq, inArray, isNull, or, type SQL, sql } from 'drizzle-orm'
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
 */
const orphanEligible = and(
  eq(aiTask.status, 'queued'),
  isNull(aiTask.startedAt),
  isNull(aiTask.providerJobId),
  sql`coalesce(${aiTask.output}->>'submissionAttempted', 'false') <> 'true'`,
  sql`${aiTask.createdAt} >= ${bulkJobFloorSql}`,
  sql`${aiTask.createdAt} <= now() - make_interval(secs => ${MEDIA_ORPHAN_GRACE_MS / 1000})`,
  sql`${aiTask.deadlineAt} > now()`,
) as SQL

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
 * 复核不通过（工作流已推进、已取消或已结算）返回 null。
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
        and(eq(aiTask.id, ref.taskId), eq(aiTask.workspaceId, ref.workspaceId), orphanEligible),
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

/** 轮转进度：上一轮核对到的最后一条（建单时间、ID） */
export interface MediaOrphanCursor {
  readonly createdAt: string
  readonly id: string
}

export interface MediaOrphanReclaimResult {
  /** 确认工作流不存在并已结算的任务数 */
  reclaimed: number
  /** 实例查询失败（超时、权限等）而未处理的任务数 */
  unchecked: number
  /** 下一轮从这里之后继续；本轮没有候选时为 null（下一轮从最早的开始） */
  next: MediaOrphanCursor | null
  guard: BulkJobOutcome
}

/**
 * 定时回收孤立媒体任务：建单与预扣已提交、工作流却没有启动（提交请求在两步之间被中断）。
 * 候选按建单时间升序、每轮限量，从上一轮的进度之后继续，到末尾再从最早的开始，
 * 实例一直存在或一直查询失败的任务不会让后面的候选永远轮不到。
 * `isMissing` 只有实例明确不存在才返回 true；查询失败与实例存在都不改动任务，也不重新提交。
 */
export async function runMediaOrphanReclaim(
  db: Database,
  isMissing: (instanceId: string) => Promise<boolean>,
  now = new Date(),
  options: {
    cap?: number
    after?: MediaOrphanCursor | null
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
      next: options.after ?? null,
      guard: bulkJobSkipped(verdict.reason),
    }
  const { workspaceIds } = options
  const scope = workspaceIds
    ? workspaceIds.length
      ? inArray(aiTask.workspaceId, [...workspaceIds])
      : sql`false`
    : undefined
  const select = (after?: SQL) =>
    db
      .select({
        id: aiTask.id,
        workspaceId: aiTask.workspaceId,
        workflowInstanceId: aiTask.workflowInstanceId,
        // 保留数据库的微秒精度，游标比较才不会把上一轮最后一条再取一次
        createdAt: sql<string>`${aiTask.createdAt}::text`,
      })
      .from(aiTask)
      .where(and(orphanEligible, scope, after))
      .orderBy(asc(aiTask.createdAt), asc(aiTask.id))
  const { after } = options
  const afterCursor = after
    ? (or(
        sql`${aiTask.createdAt} > ${after.createdAt}::timestamptz`,
        and(
          sql`${aiTask.createdAt} = ${after.createdAt}::timestamptz`,
          sql`${aiTask.id} > ${after.id}`,
        ),
      ) as SQL)
    : undefined
  const candidates = await select(afterCursor).limit(cap)
  // 到末尾后从最早的接着取，凑满本轮上限；同一轮不重复核对
  if (after && candidates.length < cap) {
    const seen = new Set(candidates.map((candidate) => candidate.id))
    for (const row of await select().limit(cap - candidates.length))
      if (!seen.has(row.id)) candidates.push(row)
  }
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
  const last = candidates.at(-1)
  return {
    reclaimed,
    unchecked,
    next: last ? { createdAt: last.createdAt, id: last.id } : null,
    guard: bulkJobOutcome({ processed: candidates.length, cap, outOfRange }),
  }
}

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
import { and, eq, inArray, isNull, type SQL, sql } from 'drizzle-orm'
import { settleMediaTask } from './tasks.ts'

/**
 * 建单后多久仍未启动工作流才算孤立任务。提交请求在 waitUntil 里最多再运行约 30 秒，
 * 宽限期远大于它，回收时原请求不会还在创建同一个实例。
 */
export const MEDIA_ORPHAN_GRACE_MS = 5 * 60_000
/** 每轮最多核对的孤立候选（每条一次工作流实例查询） */
export const MEDIA_ORPHAN_RECLAIM_CAP = 50
/**
 * 领取租约：核对时间在这段时间之内的任务不再领取，前一轮还在处理（如卡在实例查询）时
 * 后一轮领不到同一任务。一轮一次领取整批，实例查询累计上限 8 分 20 秒（50 条 × 10 秒），
 * 结算锁等待不受此上限；Cloudflare 以 15 分钟运行限制封顶，Node 调度串行。租约取 15 分钟。
 */
export const MEDIA_ORPHAN_CLAIM_LEASE_MS = 15 * 60_000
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
  /** 实例查询或结算出错的任务数；这些任务恢复领取前的核对时间，下一轮优先重查 */
  failed: number
  guard: BulkJobOutcome
}

/**
 * 定时回收孤立媒体任务：建单与预扣已提交、工作流却没有启动（提交请求在两步之间被中断）。
 * 候选按上次核对时间（任务行的 orphan_checked_at，从未核对的最先）、再按建单时间升序，
 * 每轮限量原子领取并记下本轮核对时间，核对时间还在租约内的不再领取（仍持租约的任务不会被另一轮领取，出错恢复的下一轮可再被领取）；
 * 实例一直存在的任务排到最后，不会让后面的候选永远轮不到；查询或结算出错的恢复领取前的
 * 核对时间，下一轮优先重查。进度只在任务行上，不依赖缓存。
 * `isMissing` 只有实例明确不存在才返回 true；查询失败与实例存在都不改动任务，也不重新提交。
 */
export async function runMediaOrphanReclaim(
  db: Database,
  isMissing: (instanceId: string) => Promise<boolean>,
  now = new Date(),
  options: {
    cap?: number
    /** 仅供测试：替换单条结算，用来模拟结算出错 */
    settle?: typeof reclaimOrphanedMediaTask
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
      failed: 0,
      guard: bulkJobSkipped(verdict.reason),
    }
  const { workspaceIds } = options
  const scope = workspaceIds
    ? workspaceIds.length
      ? inArray(aiTask.workspaceId, [...workspaceIds])
      : sql`false`
    : undefined
  // 原子领取：同一条语句里挑出候选并记下本轮核对时间。核对时间还在租约内的不领取，
  // 仍持租约（15 分钟内刚领取）的任务不会被另一轮领取；出错恢复的任务下一轮可再被领取
  // （SKIP LOCKED 只是让同时领取的两条语句互不等待，正确性靠租约）。返回领取前的核对时间，出错时恢复它
  const claimed = (await db.execute(sql`
    with picked as (
      select ${aiTask.id} as id, ${aiTask.orphanCheckedAt} as prev
      from ${aiTask}
      where ${and(
        orphanEligible,
        scope,
        sql`(${aiTask.orphanCheckedAt} is null or ${aiTask.orphanCheckedAt} <= clock_timestamp() - make_interval(secs => ${MEDIA_ORPHAN_CLAIM_LEASE_MS / 1000}))`,
      )}
      order by ${aiTask.orphanCheckedAt} asc nulls first, ${aiTask.createdAt} asc, ${aiTask.id} asc
      limit ${cap}
      for update skip locked
    )
    update ${aiTask} set orphan_checked_at = clock_timestamp(), updated_at = ${aiTask.updatedAt}
    from picked where ${aiTask.id} = picked.id
    returning ${aiTask.id} as id, ${aiTask.workspaceId} as workspace_id,
      ${aiTask.workflowInstanceId} as workflow_instance_id,
      ${aiTask.createdAt}::text as created_at, picked.prev::text as prev,
      ${aiTask.orphanCheckedAt}::text as checked_at
  `)) as unknown as {
    id: string
    workspace_id: string
    workflow_instance_id: string | null
    created_at: string
    prev: string | null
    checked_at: string
  }[]
  // returning 不保证顺序：按领取时的顺序逐条处理（时间文本同格式，可按字典序比较）
  const candidates = [...claimed].sort(
    (a, b) =>
      Number(a.prev !== null) - Number(b.prev !== null) ||
      (a.prev ?? '').localeCompare(b.prev ?? '') ||
      a.created_at.localeCompare(b.created_at) ||
      a.id.localeCompare(b.id),
  )
  const settle = options.settle ?? reclaimOrphanedMediaTask
  let reclaimed = 0
  let failed = 0
  // 出错时恢复领取前的核对时间，下一轮优先重查、不推迟退积分；之后又被领取过的不动
  const restore = (candidate: (typeof candidates)[number]) =>
    db
      .update(aiTask)
      .set({
        orphanCheckedAt: candidate.prev === null ? null : sql`${candidate.prev}::timestamptz`,
        updatedAt: sql`${aiTask.updatedAt}`,
      })
      .where(
        and(
          eq(aiTask.id, candidate.id),
          sql`${aiTask.orphanCheckedAt} = ${candidate.checked_at}::timestamptz`,
        ),
      )
      .catch((restoreError: unknown) =>
        log.warn('ai.media.orphan_restore_failed', {
          taskId: candidate.id,
          errorName: restoreError instanceof Error ? restoreError.name : typeof restoreError,
        }),
      )
  // 每条的查询与结算各自隔离：单条出错只记日志，不回滚别的、不中断整轮
  for (const candidate of candidates) {
    let missing: boolean
    try {
      missing = await isMissing(candidate.workflow_instance_id ?? candidate.id)
    } catch (error) {
      failed++
      log.warn('ai.media.orphan_check_failed', {
        taskId: candidate.id,
        errorName: error instanceof Error ? error.name : typeof error,
      })
      await restore(candidate)
      continue
    }
    if (!missing) continue
    try {
      const settled = await settle(db, {
        workspaceId: candidate.workspace_id,
        taskId: candidate.id,
      })
      if (settled) {
        reclaimed++
        log.info('ai.media.orphan_reclaimed', {
          taskId: candidate.id,
          workspaceId: candidate.workspace_id,
        })
      }
    } catch (error) {
      failed++
      log.error('ai.media.orphan_reclaim_failed', {
        taskId: candidate.id,
        errorName: error instanceof Error ? error.name : typeof error,
      })
      await restore(candidate)
    }
  }
  return {
    reclaimed,
    failed,
    guard: bulkJobOutcome({ processed: candidates.length, cap, outOfRange }),
  }
}

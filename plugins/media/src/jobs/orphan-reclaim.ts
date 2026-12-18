import {
  MEDIA_ORPHAN_GRACE_MS,
  MEDIA_ORPHAN_RECLAIM_CAP,
  type MediaOrphanCursor,
  runMediaOrphanReclaim,
} from '@saas/ai'
import {
  type DatabaseAccess,
  isWorkflowInstanceMissing,
  type KeyValueStore,
  type Workflow,
} from '@saas/platform'
import { bulkJobOutcome } from '@saas/shared/bulk-job'
import { log } from '@saas/shared/log'

/** 与 plugin.ts 声明的 jobs 侧 workflow 绑定同名 */
const MEDIA_WORKFLOW_BINDING = 'AI_MEDIA_WORKFLOW'
/** 轮转进度存在缓存里；读不到（过期、缓存故障）就从最早的候选开始，不影响正确性 */
export const MEDIA_ORPHAN_CURSOR_KEY = 'jobs:media_orphan_reclaim:cursor'
const CURSOR_TTL_SECONDS = 86_400

async function readCursor(cache: KeyValueStore): Promise<MediaOrphanCursor | null> {
  try {
    const value = await cache.get<MediaOrphanCursor>(MEDIA_ORPHAN_CURSOR_KEY, 'json')
    return value && typeof value.createdAt === 'string' && typeof value.id === 'string'
      ? value
      : null
  } catch {
    log.warn('ai.media.orphan_cursor_unavailable')
    return null
  }
}

/**
 * 孤立媒体任务回收（十分钟组）：建单与预扣已提交、工作流却没有启动的排队任务，
 * 确认实例不存在后按启动失败全额释放预扣并通知，不必等 2 小时截止与预扣回收。
 */
export const mediaOrphanReclaim = {
  id: 'media_orphan_reclaim',
  group: 'ten-minute',
  safety: {
    kind: 'destroy-credit',
    cap: MEDIA_ORPHAN_RECLAIM_CAP,
    capUnit: '个排队任务（每个一次实例查询）',
    order: 'created_at 升序，再按 ID；从上一轮进度之后继续，到末尾从最早的开始',
    timeGuard: `数据库时钟为基准、应用时钟偏差 ≤5 分钟；只处理建单已满 ${MEDIA_ORPHAN_GRACE_MS / 60_000} 分钟、未到截止时间的任务，created_at 早于下限的不处理并告警`,
  },
  async run(context: {
    db: DatabaseAccess
    cache: KeyValueStore
    workflows?: Readonly<Record<string, Pick<Workflow, 'get'>>>
  }) {
    const workflow = context.workflows?.[MEDIA_WORKFLOW_BINDING]
    // 本目标没有装配媒体工作流（未开图片 / 视频或缺存储与回调密钥）时不会有任务启动，无需回收
    if (!workflow) return { guard: bulkJobOutcome({ processed: 0, cap: MEDIA_ORPHAN_RECLAIM_CAP }) }
    const result = await runMediaOrphanReclaim(
      context.db.business(),
      (id) => isWorkflowInstanceMissing(workflow, id),
      undefined,
      { after: await readCursor(context.cache) },
    )
    try {
      if (result.next)
        await context.cache.put(MEDIA_ORPHAN_CURSOR_KEY, JSON.stringify(result.next), {
          expirationTtl: CURSOR_TTL_SECONDS,
        })
    } catch {
      log.warn('ai.media.orphan_cursor_unavailable')
    }
    return { guard: result.guard }
  },
} as const

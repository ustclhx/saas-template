import { MEDIA_ORPHAN_GRACE_MS, MEDIA_ORPHAN_RECLAIM_CAP, runMediaOrphanReclaim } from '@saas/ai'
import { type DatabaseAccess, isWorkflowInstanceMissing, type Workflow } from '@saas/platform'
import { bulkJobOutcome } from '@saas/shared/bulk-job'

/** 与 plugin.ts 声明的 jobs 侧 workflow 绑定同名 */
const MEDIA_WORKFLOW_BINDING = 'AI_MEDIA_WORKFLOW'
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
    order: '上次核对时间升序（从未核对的最先，进度记在任务行上），再按 created_at 升序、ID',
    timeGuard: `数据库时钟为基准、应用时钟偏差 ≤5 分钟；只处理建单已满 ${MEDIA_ORPHAN_GRACE_MS / 60_000} 分钟、未到截止时间的任务，created_at 早于下限的不处理并告警`,
  },
  async run(context: {
    db: DatabaseAccess
    workflows?: Readonly<Record<string, Pick<Workflow, 'get'>>>
  }) {
    const workflow = context.workflows?.[MEDIA_WORKFLOW_BINDING]
    // 本目标没有装配媒体工作流（未开图片 / 视频或缺存储与回调密钥）时不会有任务启动，无需回收
    if (!workflow) return { guard: bulkJobOutcome({ processed: 0, cap: MEDIA_ORPHAN_RECLAIM_CAP }) }
    const result = await runMediaOrphanReclaim(context.db.business(), (id) =>
      isWorkflowInstanceMissing(workflow, id),
    )
    return { guard: result.guard }
  },
} as const

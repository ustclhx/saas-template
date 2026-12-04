// biome-ignore-all lint/plugin: 运营通知统计跨空间，只读审计标记与死信表，不含业务数据。
// 运营通知每日心跳：告警渠道失效时没有任何提示，运维每天收不到这条就知道该查了。
// 与告警走完全相同的路径（events 队列 → deliverOperations → 已配置的全部渠道），挂在每日 03:00 的
// 维护触发器上，不新增 Cron 触发器。
import type { Database } from '@saas/db'
import type { DatabaseAccess, QueueProducer } from '@saas/platform'
import { utcDay } from '@saas/shared/bulk-job'
import { log } from '@saas/shared/log'
import { sql } from 'drizzle-orm'
import { enqueueOperations } from '../bulk-jobs.ts'
import type { OperationsEvent } from '../notifications/operations.ts'

export const OPERATIONS_HEARTBEAT_EVENT = 'ops.heartbeat'

/** 运营通知成功送达时 deliverOperations 写的审计动作（按渠道） */
const SENT_ACTIONS = [
  'operations.sent.telegram',
  'operations.sent.discord',
  'operations.sent.webhook',
]

export interface OperationsDeliveryStats {
  /** 过去 24 小时成功送达次数（一条通知送到两个渠道记 2；心跳自己的送达不计） */
  delivered24h: number
  /** 过去 24 小时最终投递失败、进入死信的运营通知消息条数（按队列消息计，含心跳本身） */
  failed24h: number
  /** 当前保存的死信条数（全部队列） */
  deadLetters: number
  /** 最近一次成功送达告警的时间（心跳自己的送达不计）；从未送达时为 null */
  lastDeliveredAt: string | null
}

/** 统计口径以数据库时钟为准；只返回计数与时间，不含任何空间、用户或渠道地址 */
export async function operationsDeliveryStats(db: Database): Promise<OperationsDeliveryStats> {
  const actions = sql.join(
    SENT_ACTIONS.map((action) => sql`${action}`),
    sql`, `,
  )
  // 心跳自己的送达记录（targetId 以 ops.heartbeat: 开头）不计入：否则渠道断了一天、刚恢复那天
  // 看到的「最近送达」只是前一天的心跳，看不出中断。死信按队列消息计：Cloudflare 死信把原消息包在
  // body.body 里，自托管任务引擎直接存原消息。
  const [row] = await db.execute<{
    delivered: number
    failed: number
    dead: number
    last: string | Date | null
  }>(sql`
    select
      (select count(*)::int from audit_log
        where action in (${actions}) and target_id not like 'ops.heartbeat:%'
          and created_at > now() - interval '24 hours') as delivered,
      (select count(*)::int from job_engine.dead_letter d
        join job_engine.message m on m.id = d.message_id
        where d.created_at > now() - interval '24 hours'
          and jsonb_typeof(coalesce(m.body -> 'body' -> 'operations', m.body -> 'operations')) = 'array'
      ) as failed,
      (select count(*)::int from job_engine.dead_letter) as dead,
      (select max(created_at) from audit_log
        where action in (${actions}) and target_id not like 'ops.heartbeat:%') as last`)
  return {
    delivered24h: Number(row?.delivered ?? 0),
    failed24h: Number(row?.failed ?? 0),
    deadLetters: Number(row?.dead ?? 0),
    lastDeliveredAt: row?.last ? new Date(row.last).toISOString() : null,
  }
}

/** 每天一条：sourceId 按 UTC 日去重，同一天重跑或重投不会重复送达 */
export function heartbeatEvent(stats: OperationsDeliveryStats, now: Date): OperationsEvent {
  return { event: OPERATIONS_HEARTBEAT_EVENT, sourceId: `heartbeat:${utcDay(now)}`, ...stats }
}

export async function runOperationsHeartbeat(
  context: { db: DatabaseAccess; eventsQueue?: QueueProducer<unknown> },
  now = new Date(),
) {
  const stats = await operationsDeliveryStats(context.db.business())
  log.info('ops.heartbeat', { ...stats })
  await enqueueOperations(context.eventsQueue, [heartbeatEvent(stats, now)])
}

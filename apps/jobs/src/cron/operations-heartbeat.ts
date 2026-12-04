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
  /** 过去 24 小时成功送达次数（一条通知送到两个渠道记 2） */
  delivered24h: number
  /** 过去 24 小时最终投递失败、进入死信的运营通知条数（含心跳本身） */
  failed24h: number
  /** 当前保存的死信条数（全部队列） */
  deadLetters: number
  /** 最近一次成功送达的时间；从未送达时为 null */
  lastDeliveredAt: string | null
}

/** 统计口径以数据库时钟为准；只返回计数与时间，不含任何空间、用户或渠道地址 */
export async function operationsDeliveryStats(db: Database): Promise<OperationsDeliveryStats> {
  const actions = sql.join(
    SENT_ACTIONS.map((action) => sql`${action}`),
    sql`, `,
  )
  const [row] = await db.execute<{
    delivered: number
    failed: number
    dead: number
    last: string | Date | null
  }>(sql`
    select
      (select count(*)::int from audit_log
        where action in (${actions}) and created_at > now() - interval '24 hours') as delivered,
      (select count(*)::int from job_engine.dead_letter d
        join job_engine.message m on m.id = d.message_id
        where d.created_at > now() - interval '24 hours'
          and jsonb_typeof(m.body -> 'body' -> 'operations') = 'array') as failed,
      (select count(*)::int from job_engine.dead_letter) as dead,
      (select max(created_at) from audit_log where action in (${actions})) as last`)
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

import { type Database, payment, type RefundRequest, scoped } from '@saas/db'
import type { CacheFailureAlert } from '@saas/platform'
import { log, withRequestId } from '@saas/shared/log'

export interface OperationsEvent {
  event:
    | 'payment.succeeded'
    | 'refund.requested'
    | 'webhook.failed'
    | 'reconciliation.failed'
    | 'admin.step_up.rescue'
    | 'cache.failing'
  sourceId: string
  workspaceId?: string
  amount?: number
  currency?: string
  /** 缓存告警：连续失败次数 */
  count?: number
  /** 缓存告警：从第一次失败到触发的分钟数 */
  windowMinutes?: number
}

export interface OperationsQueueMessage {
  v: 1
  operations: OperationsEvent[]
  requestId?: string
}

/** 业务已提交后仅投递队列，失败不改变业务结果；消费者独立处理外部超时。 */
export async function enqueueOperations(
  queue: { send(message: unknown, options: { contentType: 'json' }): Promise<unknown> },
  event: OperationsEvent,
) {
  try {
    await queue.send(withRequestId({ v: 1, operations: [event] }), { contentType: 'json' })
  } catch {
    log.warn('operations.enqueue_failed', { event: event.event, sourceId: event.sourceId })
  }
}

export async function enqueueRefundOperations(
  db: Database,
  queue: Parameters<typeof enqueueOperations>[0],
  request: RefundRequest,
) {
  try {
    const paid = await scoped(db, request.workspaceId).findById(payment, request.paymentId)
    await enqueueOperations(queue, {
      event: 'refund.requested',
      sourceId: request.id,
      workspaceId: request.workspaceId,
      amount: request.requestedAmount ?? paid.amount - paid.refundedAmount,
      currency: paid.currency,
    })
  } catch {
    log.warn('operations.enqueue_failed', { event: 'refund.requested', sourceId: request.id })
  }
}

/**
 * 缓存读写连续失败的运营通知（@saas/platform 的 monitorKeyValueStore 触发）：来源编号「read|write:UTC 日期」，
 * 运营通知按它每渠道每天一条；只带类型、次数和时间窗，不带键名或令牌。
 */
export function cacheFailingEvent(alert: CacheFailureAlert): OperationsEvent {
  return {
    event: 'cache.failing',
    sourceId: `${alert.kind}:${alert.day}`,
    count: alert.count,
    windowMinutes: alert.windowMinutes,
  }
}

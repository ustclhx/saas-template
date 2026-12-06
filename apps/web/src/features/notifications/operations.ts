import { type Database, payment, type RefundRequest, scoped } from '@saas/db'
import { type CacheFailureAlert, cacheFailingEvent } from '@saas/platform'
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

type OperationsQueue = {
  send(message: unknown, options: { contentType: 'json' }): Promise<unknown>
}

/** 投递一条运营通知，队列拒绝时抛错（调用方要知道是否已入队时使用，如缓存失败告警的重试）。 */
export async function sendOperations(queue: OperationsQueue, event: OperationsEvent) {
  await queue.send(withRequestId({ v: 1, operations: [event] }), { contentType: 'json' })
}

/** 业务已提交后仅投递队列，失败不改变业务结果；消费者独立处理外部超时。 */
export async function enqueueOperations(queue: OperationsQueue, event: OperationsEvent) {
  try {
    await sendOperations(queue, event)
  } catch {
    log.warn('operations.enqueue_failed', { event: event.event, sourceId: event.sourceId })
  }
}

export async function enqueueRefundOperations(
  db: Database,
  queue: OperationsQueue,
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

/** 缓存失败告警的投递：队列缺失或拒绝时记日志并抛错，让监控记为未投递、间隔后重试。 */
export function cacheAlertSender(queue: OperationsQueue | undefined) {
  return async (alert: CacheFailureAlert) => {
    try {
      if (!queue) throw new Error('Events queue unavailable')
      await sendOperations(queue, cacheFailingEvent(alert))
    } catch (error) {
      log.warn('operations.enqueue_failed', { event: 'cache.failing', sourceId: alert.kind })
      throw error
    }
  }
}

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
  /** 缓存告警：触发判定的失败次数（阈值） */
  count?: number
  /** 缓存告警：触发判定的几次失败从第一次到最后一次的分钟数 */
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

/** 业务已提交后仅投递队列，失败不改变业务结果；消费者独立处理外部超时。 */
export async function enqueueOperations(queue: OperationsQueue, event: OperationsEvent) {
  try {
    await queue.send(withRequestId({ v: 1, operations: [event] }), { contentType: 'json' })
  } catch {
    log.warn('operations.enqueue_failed', { eventName: event.event, sourceId: event.sourceId })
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
    log.warn('operations.enqueue_failed', { eventName: 'refund.requested', sourceId: request.id })
  }
}

/**
 * 缓存失败告警的投递：带期限发送（Node 队列按期限让写入到期报错）；队列缺失、拒绝或超时时记日志并抛错，
 * 让监控记为未投递、间隔后重试。
 */
export function cacheAlertSender(
  queue: { send(message: unknown, options: { timeoutMs: number }): Promise<unknown> } | undefined,
) {
  return async (alert: CacheFailureAlert, timeoutMs: number) => {
    try {
      if (!queue) throw new Error('Events queue unavailable')
      await queue.send(withRequestId({ v: 1, operations: [cacheFailingEvent(alert)] }), {
        timeoutMs,
      })
    } catch (error) {
      log.warn('operations.enqueue_failed', { eventName: 'cache.failing', sourceId: alert.kind })
      throw error
    }
  }
}

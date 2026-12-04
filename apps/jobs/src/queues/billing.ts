import { parseBillingQueueMessage } from '@saas/billing'
import type { Database } from '@saas/db'
import type { DeadLetterSink, QueueBatch, QueueFailure, QueueMessage } from '@saas/platform'
import { isAppError } from '@saas/shared'
import { parseServerAnalyticsMessage } from '@saas/shared/analytics'
import {
  type JobObserver,
  log,
  logJobObserver,
  newRequestId,
  withJobObserver,
  withLogContext,
} from '@saas/shared/log'
import { type BillingEnv, createBillingContext, postprocessBillingDelivery } from '../billing.ts'
import { deliverServerAnalytics } from '../notifications/analytics.ts'
import {
  combinedOperationsFailure,
  deliverOperations,
  normalizeOperationsEvent,
  type OperationsChannel,
  parseOperationsMessage,
} from '../notifications/operations.ts'

const EVENTS_MAX_ATTEMPTS = 6

/**
 * 最后一次尝试仍只是「结果无法确认」（如前几次 429、这次 503）：返回这些渠道，队列按无法确认结束、不进死信；
 * 其他情况返回 null，照队列策略重试或进死信。
 */
export function unconfirmedOnLastAttempt(
  error: unknown,
  attempts: number,
): OperationsChannel[] | null {
  if (attempts < EVENTS_MAX_ATTEMPTS) return null
  if (!isAppError(error) || error.code !== 'OPERATIONS_DELIVERY_UNCONFIRMED') return null
  return (error.details?.unconfirmed ?? []) as OperationsChannel[]
}

export async function handleBillingBatch(
  batch: QueueBatch<unknown>,
  env: BillingEnv,
  observer: JobObserver = logJobObserver,
  options: { deadLetters?: DeadLetterSink<unknown>; billingEnabled?: boolean } = {},
) {
  // Invalid messages never initialize a provider or touch the database.
  let context: ReturnType<typeof createBillingContext> | undefined
  let operationsDb: Database | undefined
  const failures: unknown[] = []
  for (const message of batch.messages) {
    const body = parseBillingQueueMessage(message.body)
    const operations = parseOperationsMessage(message.body)
    const analytics = parseServerAnalyticsMessage(message.body)
    if (!body && !operations && !analytics) {
      log.warn('billing.invalid', { id: message.id })
      message.ack()
      continue
    }
    // Restore the enqueuing request's ID; messages enqueued before it existed get a fresh one.
    try {
      await withLogContext(
        {
          requestId:
            body?.requestId ?? operations?.requestId ?? analytics?.requestId ?? newRequestId(),
        },
        () =>
          withJobObserver(observer, async () => {
            if (body && options.billingEnabled === false) {
              await finishFailure(
                message,
                { code: 'BILLING_DISABLED', retryable: false },
                options.deadLetters,
              )
              return
            }
            // 计费后处理与运营通知分别确认 / 重试：运营推送失败不会让计费后处理重跑，反之亦然。
            try {
              if (body) {
                context ??= createBillingContext(env)
                await postprocessBillingDelivery(context, body.deliveryId)
                log.info('billing.postprocessed', { id: message.id, deliveryId: body.deliveryId })
              } else if (operations) {
                operationsDb ??= env.db.business()
                // 同一条消息里的通知逐个投递，一条失败不挡后面的；都试过后再按合成的失败处理
                const errors: unknown[] = []
                const unconfirmed: { sourceId: string; channels: OperationsChannel[] }[] = []
                for (const raw of operations.operations) {
                  const event = normalizeOperationsEvent(raw, message.timestamp)
                  await deliverOperations(operationsDb, event).then(
                    (result) => {
                      if (result.unconfirmed.length)
                        unconfirmed.push({ sourceId: event.sourceId, channels: result.unconfirmed })
                    },
                    (error: unknown) => {
                      const channels = unconfirmedOnLastAttempt(error, message.attempts)
                      if (channels) unconfirmed.push({ sourceId: event.sourceId, channels })
                      else errors.push(error)
                    },
                  )
                }
                if (errors.length) throw combinedOperationsFailure(errors)
                // 无法确认的渠道当天不再重发（避免重复告警），确认队列消息但不记成送达；
                // 排查见 docs/runbooks/operations-notifications.md「发送结果无法确认」
                if (unconfirmed.length)
                  log.warn('operations.unconfirmed', { id: message.id, events: unconfirmed })
                else log.info('operations.delivered', { id: message.id })
              } else if (analytics) {
                operationsDb ??= env.db.business()
                await deliverServerAnalytics(operationsDb, env.analytics, analytics.analytics)
              }
              message.ack()
            } catch (error) {
              // 分析是旁路数据：实例长时间不可用时重试到上限后丢弃，不进死信、不触发运营告警；
              // 付款与注册的真相仍在数据库。
              if (!body && !operations) {
                if (message.attempts >= EVENTS_MAX_ATTEMPTS) {
                  log.warn('analytics.dropped', { id: message.id, attempts: message.attempts })
                  message.ack()
                } else {
                  message.retry({
                    delaySeconds: Math.min(30 * 2 ** Math.max(0, message.attempts - 1), 900),
                  })
                }
                return
              }
              observer.captureException(error)
              // AppError 以 HTTP status 表达失败性质；普通渠道/数据库错误仍按暂时失败处理。
              const retryable =
                !isAppError(error) ||
                error.status >= 500 ||
                error.status === 408 ||
                error.status === 429
              const terminal =
                options.deadLetters && (!retryable || message.attempts >= EVENTS_MAX_ATTEMPTS)
              const kind = body ? 'billing' : 'operations'
              log.warn(`${kind}.${terminal ? 'failed' : 'retry'}`, {
                id: message.id,
                attempts: message.attempts,
                error: error instanceof Error ? error.name : typeof error,
              })
              if (terminal) {
                await finishFailure(
                  message,
                  {
                    code: isAppError(error)
                      ? error.code
                      : error instanceof Error
                        ? error.name
                        : `${kind.toUpperCase()}_UNKNOWN_FAILURE`,
                    retryable,
                  },
                  options.deadLetters,
                )
              } else {
                message.retry({
                  delaySeconds: Math.min(30 * 2 ** Math.max(0, message.attempts - 1), 900),
                })
              }
            }
          }),
      )
    } catch (error) {
      // 死信失败不确认，且继续处理同批其他成员；出口统一向引擎报告失败。
      failures.push(error)
    }
  }
  if (failures.length) throw new AggregateError(failures, 'Events queue batch failed')
}

async function finishFailure(
  message: QueueMessage<unknown>,
  failure: QueueFailure,
  deadLetters: DeadLetterSink<unknown> | undefined,
) {
  if (deadLetters) await deadLetters.failed(message, failure)
  else message.ack()
}

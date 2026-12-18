import {
  type CacheFailureAlert,
  type CacheFailureMonitor,
  cacheFailingEvent,
  type KeyValueStore,
  monitorKeyValueStore,
  type QueueProducer,
} from '@saas/platform'
import { log, withRequestId } from '@saas/shared/log'

/**
 * 后台任务的缓存同样包一层失败计数（删号清理、分享卡清理都会写删缓存）：
 * 连续失败时经事件队列发 cache.failing，与 Web 同一来源编号、同一按日认领。
 * 队列缺失、拒绝或超时时记日志并抛错，让监控记为未投递、间隔后重试；缓存调用的结果与异常不变。
 */
export function monitorJobsCache(
  kv: KeyValueStore,
  monitor: CacheFailureMonitor,
  eventsQueue: QueueProducer<unknown> | undefined,
  keepAlive?: (pending: Promise<void>) => void,
): KeyValueStore {
  return monitorKeyValueStore(
    kv,
    monitor,
    async (alert: CacheFailureAlert, timeoutMs: number) => {
      try {
        if (!eventsQueue) throw new Error('Events queue unavailable')
        // 带期限发送：Node 队列按期限让写入到期报错；Cloudflare 由监控自己的期限兜底
        await eventsQueue.send(withRequestId({ v: 1, operations: [cacheFailingEvent(alert)] }), {
          timeoutMs,
        })
      } catch (error) {
        log.warn('operations.enqueue_failed', { eventName: 'cache.failing', sourceId: alert.kind })
        throw error
      }
    },
    keepAlive,
  )
}

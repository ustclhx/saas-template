import type { Database } from '@saas/db'

/** 使用现有 Drizzle 事务，不对业务暴露引擎或第二条连接。 */
export type DatabaseTransaction = Parameters<Parameters<Database['transaction']>[0]>[0]

export interface QueueSendOptions {
  delaySeconds?: number
  /**
   * 发送期限（毫秒）：Node 队列用语句超时让写入到期报错（含等锁）；Cloudflare Queues 没有这个参数，
   * 由调用方自己的期限兜底（缓存失败告警即如此）。
   */
  timeoutMs?: number
}
export interface QueueProducer<T> {
  send(body: T, options?: QueueSendOptions): Promise<void>
  sendBatch(messages: readonly { body: T; delaySeconds?: number }[]): Promise<void>
}

/** 与普通 send 独立：B 以同一事务或 outbox 保证回滚不投递。 */
export interface TransactionalEnqueue<T> {
  enqueue(tx: DatabaseTransaction, body: T): Promise<void>
}

export interface QueueMessage<T> {
  readonly id: string
  readonly body: T
  readonly attempts: number
  readonly timestamp: Date
  ack(): void
  retry(options?: QueueSendOptions): void
}
export interface QueueBatch<T> {
  readonly queue: string
  readonly messages: readonly QueueMessage<T>[]
  ackAll(): void
  retryAll(options?: QueueSendOptions): void
}

/** 消费者报告有效消息终态失败；成功/无效消息才直接 ack。 */
export interface QueueFailure {
  readonly code: string
  readonly retryable: boolean
}
export interface DeadLetterSink<T> {
  /** 持久记录或可靠投递至死信队列后才确认消息；邮件是否装配由目标策略决定。 */
  failed(message: QueueMessage<T>, failure: QueueFailure): Promise<void>
}

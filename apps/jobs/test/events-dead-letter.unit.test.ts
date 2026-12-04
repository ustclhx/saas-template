import type { Database } from '@saas/db'
import type { QueueBatch, QueueMessage } from '@saas/platform'
import { AppError } from '@saas/shared'
import { afterEach, expect, it, vi } from 'vitest'
import {
  createEventsDeadLetterSink,
  handleEventsDeadLetterBatch,
} from '../src/queues/events-dead-letter.ts'

const settings = vi.hoisted(() => new Map<string, string>())
vi.mock('@saas/db', async (original) => ({
  ...(await original<typeof import('@saas/db')>()),
  dbSettingStore: () => ({}),
  getSetting: async (_ctx: unknown, key: string) => settings.get(key) ?? '',
}))
afterEach(() => {
  settings.clear()
  vi.restoreAllMocks()
})

function message(body: unknown = { v: 1, deliveryId: 'fixture' }): QueueMessage<unknown> {
  return {
    id: 'original-id',
    body,
    attempts: 6,
    timestamp: new Date('2026-10-24T00:00:00Z'),
    ack: vi.fn(),
    retry: vi.fn(),
  }
}
it('forwards original identity and failure before acknowledging, and retries failed sends', async () => {
  const original = message()
  const send = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(undefined)
  const sink = createEventsDeadLetterSink('events-production', { send, sendBatch: vi.fn() })
  await expect(
    sink.failed(original, { code: 'UPSTREAM_TIMEOUT', retryable: true }),
  ).rejects.toThrow('offline')
  expect(original.ack).not.toHaveBeenCalled()
  expect(original.retry).toHaveBeenCalledOnce()
  await sink.failed(original, { code: 'UPSTREAM_TIMEOUT', retryable: true })
  expect(send).toHaveBeenLastCalledWith(
    expect.objectContaining({
      messageId: original.id,
      queue: 'events-production',
      attempts: 6,
      failure: { code: 'UPSTREAM_TIMEOUT', retryable: true },
      body: original.body,
    }),
  )
  expect(original.ack).toHaveBeenCalledOnce()
})
it('persists before alerting and acknowledges only after both succeed; retries independently', async () => {
  const source = message()
  const send = vi.fn()
  await createEventsDeadLetterSink('events-production', { send, sendBatch: vi.fn() }).failed(
    source,
    { code: 'UPSTREAM_TIMEOUT', retryable: true },
  )
  const first = message(send.mock.calls[0]?.[0])
  const second = message(send.mock.calls[0]?.[0])
  const commit = vi
    .fn()
    .mockRejectedValueOnce(new Error('database offline'))
    .mockResolvedValue(undefined)
  const db = { transaction: commit } as unknown as Database
  const alert = vi.fn().mockRejectedValueOnce(new Error('alert offline'))
  const batch = {
    queue: 'events-dlq-production',
    messages: [first, second],
  } as unknown as QueueBatch<unknown>
  await handleEventsDeadLetterBatch(batch, db, alert)
  expect(commit).toHaveBeenCalledTimes(2)
  expect(alert).toHaveBeenCalledOnce()
  expect(first.ack).not.toHaveBeenCalled()
  expect(first.retry).toHaveBeenCalledOnce()
  expect(second.ack).not.toHaveBeenCalled()
  expect(second.retry).toHaveBeenCalledOnce()
  alert.mockResolvedValue(undefined)
  await handleEventsDeadLetterBatch({ ...batch, messages: [second] }, db, alert)
  expect(second.ack).toHaveBeenCalledOnce()
})

it('retains raw native DLQ messages and explicitly marks unavailable platform failure details', async () => {
  const original = message({ v: 1, operations: [{ event: 'webhook.failed', sourceId: 'fixture' }] })
  const values = vi.fn(() => ({ onConflictDoNothing: vi.fn().mockResolvedValue(undefined) }))
  const tx = { insert: vi.fn(() => ({ values })) }
  const db = {
    transaction: (run: (value: typeof tx) => Promise<void>) => run(tx),
  } as unknown as Database
  const alert = vi.fn().mockResolvedValue(undefined)
  await handleEventsDeadLetterBatch(
    { queue: 'events-dlq-staging', messages: [original] } as unknown as QueueBatch<unknown>,
    db,
    alert,
  )
  expect(values).toHaveBeenCalledWith(
    expect.objectContaining({
      idempotencyKey: original.id,
      body: expect.objectContaining({
        queue: 'events-staging',
        messageId: original.id,
        attempts: 6,
        body: original.body,
      }),
    }),
  )
  expect(values).toHaveBeenCalledWith(
    expect.objectContaining({
      queue: 'events-staging',
      attempts: 6,
      code: 'EVENTS_CONSUMER_CRASH_REASON_UNAVAILABLE',
    }),
  )
  expect(alert).toHaveBeenCalledOnce()
  expect(original.ack).toHaveBeenCalledOnce()
})

async function deadLetterOf(body: unknown, code: string) {
  const send = vi.fn()
  await createEventsDeadLetterSink('events-production', { send, sendBatch: vi.fn() }).failed(
    message(body),
    { code, retryable: false },
  )
  return message(send.mock.calls[0]?.[0])
}

it('acknowledges once persisted when the alert channel rejects the request (configuration error)', async () => {
  // 不每分钟重投到同一个坏渠道
  const dead = await deadLetterOf({ v: 1, deliveryId: 'fixture' }, 'OPERATIONS_WEBHOOK_REJECTED')
  const db = { transaction: vi.fn().mockResolvedValue(undefined) } as unknown as Database
  const alert = vi
    .fn()
    .mockRejectedValue(new AppError('OPERATIONS_WEBHOOK_REJECTED', 'rejected', { status: 422 }))
  const batch = { queue: 'events-dlq-production', messages: [dead] }
  await handleEventsDeadLetterBatch(batch as unknown as QueueBatch<unknown>, db, alert)
  expect(dead.ack).toHaveBeenCalledOnce()
  expect(dead.retry).not.toHaveBeenCalled()
})

it('records a failed heartbeat as a dead letter without a chained dead-letter alert', async () => {
  const dead = await deadLetterOf(
    { v: 1, operations: [{ event: 'ops.heartbeat', sourceId: 'heartbeat:2026-12-04' }] },
    'OPERATIONS_WEBHOOK_DELIVERY_FAILED',
  )
  const transaction = vi.fn().mockResolvedValue(undefined)
  const alert = vi.fn()
  const batch = { queue: 'events-dlq-production', messages: [dead] }
  await handleEventsDeadLetterBatch(
    batch as unknown as QueueBatch<unknown>,
    { transaction } as unknown as Database,
    alert,
  )
  expect(transaction).toHaveBeenCalledOnce()
  expect(alert).not.toHaveBeenCalled()
  expect(dead.ack).toHaveBeenCalledOnce()
  // 其他运营通知的死信照常告警
  const other = await deadLetterOf(
    { v: 1, operations: [{ event: 'webhook.failed', sourceId: 'delivery-1' }] },
    'OPERATIONS_WEBHOOK_DELIVERY_FAILED',
  )
  await handleEventsDeadLetterBatch(
    { queue: 'events-dlq-production', messages: [other] } as unknown as QueueBatch<unknown>,
    { transaction } as unknown as Database,
    alert,
  )
  expect(alert).toHaveBeenCalledOnce()
})

it('dead-letter alert with mixed failures retries only the transient channel, then acknowledges', async () => {
  const discordUrl = 'https://discord.com/api/webhooks/1/fixture'
  const webhookUrl = 'https://hooks.example.com/ops'
  settings.set('operations.discordWebhookUrl', discordUrl)
  settings.set('operations.webhookUrl', webhookUrl)
  let webhookCalls = 0
  const http = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    if (String(input).startsWith(discordUrl)) return new Response(null, { status: 401 })
    return new Response(null, { status: ++webhookCalls === 1 ? 503 : 204 })
  })
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const inserted: { action: string }[] = []
  const db = {
    transaction: vi.fn().mockResolvedValue(undefined),
    select: () => ({
      from: () => ({ where: async () => inserted.map(({ action }) => ({ action })) }),
    }),
    insert: () => ({ values: async (value: { action: string }) => void inserted.push(value) }),
  } as unknown as Database
  const dead = await deadLetterOf({ v: 1, deliveryId: 'fixture' }, 'UPSTREAM_TIMEOUT')
  const batch = { queue: 'events-dlq-production', messages: [dead] }
  // 第一次：Discord 拒收、Webhook 暂时失败 → 重试
  await handleEventsDeadLetterBatch(batch as unknown as QueueBatch<unknown>, db)
  expect(dead.retry).toHaveBeenCalledOnce()
  expect(dead.ack).not.toHaveBeenCalled()
  // 第二次：只再试 Webhook，成功后剩下拒收 → 确认，不再重试
  await handleEventsDeadLetterBatch(batch as unknown as QueueBatch<unknown>, db)
  expect(dead.ack).toHaveBeenCalledOnce()
  expect(dead.retry).toHaveBeenCalledOnce()
  expect(http.mock.calls.filter(([input]) => String(input).startsWith(discordUrl))).toHaveLength(1)
  expect(webhookCalls).toBe(2)
})

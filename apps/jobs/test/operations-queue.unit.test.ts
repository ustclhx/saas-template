import type { QueueBatch } from '@saas/platform'
import { AppError } from '@saas/shared'
import { log } from '@saas/shared/log'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

// 队列入口（#636 第 1 轮审查）：发布过渡期旧版 Web 发出的「投递 ID:尝试次数」来源键统一换成
// 「投递 ID:入队 UTC 日期」；发送结果无法确认的渠道不记成送达。
const deliver = vi.hoisted(() => vi.fn())
vi.mock('../src/notifications/operations.ts', async (original) => ({
  ...(await original<typeof import('../src/notifications/operations.ts')>()),
  deliverOperations: deliver,
}))

import type { BillingEnv } from '../src/billing.ts'
import { normalizeOperationsEvent } from '../src/notifications/operations.ts'
import { handleBillingBatch, unconfirmedOnLastAttempt } from '../src/queues/billing.ts'

const env = { db: { business: () => ({}) } } as unknown as BillingEnv
const enqueuedAt = new Date('2026-12-04T23:30:00.000Z')
function message(sourceId: string) {
  return {
    id: `m-${sourceId}`,
    body: { v: 1, operations: [{ event: 'webhook.failed', sourceId }] },
    timestamp: enqueuedAt,
    attempts: 1,
    ack: vi.fn(),
    retry: vi.fn(),
  }
}
const run = (messages: ReturnType<typeof message>[]) =>
  handleBillingBatch({ messages } as unknown as QueueBatch<unknown>, env)

beforeEach(() => deliver.mockResolvedValue({ unconfirmed: [] }))
afterEach(() => vi.restoreAllMocks())

it('旧格式来源键在队列入口换成入队 UTC 日期，与新格式同日同键', async () => {
  const id = '0193a1b2-0000-7000-8000-000000000001'
  await run([message(`${id}:1`), message(`${id}:2`), message(`${id}:2026-12-04`)])
  expect(deliver.mock.calls.map(([, event]) => event.sourceId)).toEqual([
    `${id}:2026-12-04`,
    `${id}:2026-12-04`,
    `${id}:2026-12-04`,
  ])
  // 其他事件与新格式原样
  expect(
    normalizeOperationsEvent({ event: 'queue.dead_letter', sourceId: 'x:1' }, enqueuedAt),
  ).toEqual({ event: 'queue.dead_letter', sourceId: 'x:1' })
  expect(
    normalizeOperationsEvent({ event: 'webhook.failed', sourceId: `${id}:2026-12-03` }, enqueuedAt),
  ).toEqual({ event: 'webhook.failed', sourceId: `${id}:2026-12-03` })
})

it('无法确认的渠道：确认队列消息、不重试，但只记「无法确认」，不记「已送达」', async () => {
  deliver.mockResolvedValue({ unconfirmed: ['webhook', 'telegram'] })
  const info = vi.spyOn(log, 'info')
  const warn = vi.spyOn(log, 'warn')
  const entry = message('0193a1b2-0000-7000-8000-000000000002:2026-12-04')
  await run([entry])
  expect(entry.ack).toHaveBeenCalledOnce()
  expect(entry.retry).not.toHaveBeenCalled()
  expect(info).not.toHaveBeenCalledWith('operations.delivered', expect.anything())
  expect(warn).toHaveBeenCalledWith('operations.unconfirmed', {
    id: entry.id,
    events: [
      {
        sourceId: '0193a1b2-0000-7000-8000-000000000002:2026-12-04',
        channels: ['webhook', 'telegram'],
      },
    ],
  })
})

it('只剩「无法确认」的失败：未到上限照常重试，到了上限按无法确认结束（不进死信）', () => {
  const unconfirmed = new AppError('OPERATIONS_DELIVERY_UNCONFIRMED', 'unconfirmed', {
    status: 503,
    details: { unconfirmed: ['webhook'] },
  })
  expect(unconfirmedOnLastAttempt(unconfirmed, 1)).toBeNull()
  expect(unconfirmedOnLastAttempt(unconfirmed, 5)).toBeNull()
  expect(unconfirmedOnLastAttempt(unconfirmed, 6)).toEqual(['webhook'])
  // 其他失败照旧走队列策略（重试或死信）
  const other = new AppError('OPERATIONS_WEBHOOK_DELIVERY_FAILED', 'failed', { status: 503 })
  expect(unconfirmedOnLastAttempt(other, 6)).toBeNull()
})

import { env } from 'cloudflare:workers'
import { auditLog, createDb } from '@saas/db'
import { newId } from '@saas/shared'
import { eq, inArray } from 'drizzle-orm'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { operationsDeliveryStats } from '../src/cron/operations-heartbeat.ts'
import {
  deliverOperations,
  normalizeOperationsEvent,
  parseOperationsMessage,
} from '../src/notifications/operations.ts'

const settings = vi.hoisted(
  () =>
    ({
      'operations.webhookUrl': 'https://offline.example.test/operations',
    }) as Record<string, string>,
)
vi.mock('@saas/db', async (original) => ({
  ...(await original<typeof import('@saas/db')>()),
  getSetting: async (_ctx: unknown, key: string) => settings[key] ?? '',
}))

// 统计口径是全库计数：其他用例也可能写审计或死信，这里按插入前后的差值断言。
const db = createDb(env.HYPERDRIVE)
const migrator = createDb(env.HYPERDRIVE_MIGRATOR).$client
const marker = `heartbeat-test-${newId()}`
const queue = `cloudflare:${marker}`
const messages = [newId(), newId(), newId(), newId()]

afterAll(async () => {
  await migrator`delete from audit_log where target_id like ${`%${marker}%`}`
  await migrator`delete from job_engine.dead_letter where message_id in ${migrator(messages)}`
  await migrator`delete from job_engine.message where id in ${migrator(messages)}`
  await migrator`delete from job_engine.queue where name = ${queue}`
})

it('counts deliveries and operations dead letters of the last 24 hours, and all stored dead letters', async () => {
  const before = await operationsDeliveryStats(db)
  const sql = migrator
  // 送达：24 小时内两个渠道各一次计 2；30 小时前的不计入 24 小时，但仍可能是最近一次送达之前的记录
  for (const [action, age] of [
    ['operations.sent.webhook', '1 hour'],
    ['operations.sent.telegram', '2 hours'],
    ['operations.sent.discord', '30 hours'],
    // 不是送达标记的审计不计
    ['setting.updated', '1 hour'],
  ] as const)
    await sql`insert into audit_log (id,action,target_type,target_id,created_at)
      values (${newId()},${action},'operations_event',${`${marker}:${action}`},now() - ${age}::interval)`
  // 心跳自己的送达（刚刚发出）不计入送达数，也不能把「最近送达」拉到现在：
  // 否则渠道断了一天、刚恢复那天看不出中断
  await sql`insert into audit_log (id,action,target_type,target_id,created_at)
    values (${newId()},'operations.sent.webhook','operations_event',${`ops.heartbeat:${marker}`},now())`
  await sql`insert into job_engine.queue (name,policy) values (${queue},'{}')`
  // 死信：24 小时内的运营通知计入失败数；非运营通知只计入死信总数；30 小时前的运营通知不计入失败数
  for (const [index, body, age] of [
    [0, { body: { v: 1, operations: [{ event: 'ops.heartbeat', sourceId: marker }] } }, '1 hour'],
    [1, { body: { v: 1, deliveryId: marker } }, '1 hour'],
    [
      2,
      { body: { v: 1, operations: [{ event: 'webhook.failed', sourceId: marker }] } },
      '30 hours',
    ],
    // 自托管任务引擎直接存原消息（没有 body.body 包装），同样计入失败数
    [3, { v: 1, operations: [{ event: 'ops.heartbeat', sourceId: marker }] }, '1 hour'],
  ] as const) {
    const id = messages[index] as string
    await sql`insert into job_engine.message (id,queue,body,state,attempts)
      values (${id},${queue},${JSON.stringify(body)}::jsonb,'dead',6)`
    await sql`insert into job_engine.dead_letter (message_id,queue,attempts,code,retryable,created_at)
      values (${id},${marker},6,'TEST',0,now() - ${age}::interval)`
  }
  const after = await operationsDeliveryStats(db)
  expect(after.delivered24h - before.delivered24h).toBe(2)
  expect(after.failed24h - before.failed24h).toBe(2)
  expect(after.deadLetters - before.deadLetters).toBe(4)
  // 最近一次告警送达是 1 小时前那条，不是刚发出的心跳
  const last = Date.parse(after.lastDeliveredAt ?? '')
  expect(last).toBeGreaterThan(Date.now() - 2 * 3_600_000)
  expect(last).toBeLessThan(Date.now() - 30 * 60_000)
})

it('excludes the heartbeat’s own deliveries from delivered24h and lastDeliveredAt', async () => {
  // 审查复验用例：只写一条 23 小时 59 分钟前的成功心跳，两项成功指标都不能变
  const before = await operationsDeliveryStats(db)
  for (const action of ['operations.sent.webhook', 'operations.sent.telegram'])
    await migrator`insert into audit_log (id,action,target_type,target_id,created_at)
      values (${newId()},${action},'operations_event',${`ops.heartbeat:heartbeat:${marker}`},now() - interval '23 hours 59 minutes')`
  const after = await operationsDeliveryStats(db)
  expect(after.delivered24h).toBe(before.delivered24h)
  expect(after.lastDeliveredAt).toBe(before.lastDeliveredAt)
})

it('records one audit for three same-day webhook failures and another on the next UTC day', async () => {
  const deliveryId = `${marker}-delivery`
  const first = `${deliveryId}:2026-12-04`
  const next = `${deliveryId}:2026-12-05`
  const targetIds = [`webhook.failed:${first}`, `webhook.failed:${next}`]
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async () => new Response(null, { status: 204 }))
  const deliver = async (sourceId: string) => {
    const message = parseOperationsMessage({
      v: 1,
      operations: [{ event: 'webhook.failed', sourceId }],
    })
    const event = message?.operations[0]
    if (!event) throw new Error('Expected a valid operations queue event')
    await deliverOperations(db, event)
  }
  try {
    for (let attempt = 0; attempt < 3; attempt++) await deliver(first)
    expect(fetch).toHaveBeenCalledTimes(1)
    const sent = await db
      .select({ action: auditLog.action })
      .from(auditLog)
      .where(eq(auditLog.targetId, targetIds[0] as string))
    expect(sent.map(({ action }) => action).sort()).toEqual([
      'operations.claimed.webhook',
      'operations.sent.webhook',
    ])

    await deliver(next)
    expect(fetch).toHaveBeenCalledTimes(2)
    const all = await db
      .select({ targetId: auditLog.targetId })
      .from(auditLog)
      .where(inArray(auditLog.targetId, targetIds))
    expect(all.map(({ targetId }) => targetId).sort()).toEqual([
      targetIds[0],
      targetIds[0],
      targetIds[1],
      targetIds[1],
    ])
  } finally {
    fetch.mockRestore()
  }
})

it('claims one webhook failure across concurrent consumers and allows the next UTC day', async () => {
  const sameDay = {
    event: 'webhook.failed' as const,
    sourceId: `${marker}-concurrent:2026-12-04`,
  }
  const otherConsumer = createDb(env.HYPERDRIVE)
  let finishFirst!: (response: Response) => void
  let started!: () => void
  const firstStarted = new Promise<void>((resolve) => {
    started = resolve
  })
  const firstResponse = new Promise<Response>((resolve) => {
    finishFirst = resolve
  })
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementationOnce(() => {
      started()
      return firstResponse
    })
    .mockImplementation(async () => new Response(null, { status: 204 }))
  const first = deliverOperations(db, sameDay)
  try {
    await Promise.race([firstStarted, first])
    // 另一个消费者正在发：这次不发，交给队列稍后重试（不按成功确认）
    await expect(deliverOperations(otherConsumer, sameDay)).rejects.toMatchObject({
      code: 'OPERATIONS_DELIVERY_UNCONFIRMED',
    })
    expect(fetch).toHaveBeenCalledTimes(1)
    finishFirst(new Response(null, { status: 204 }))
    await first
    await deliverOperations(otherConsumer, {
      ...sameDay,
      sourceId: `${marker}-concurrent:2026-12-05`,
    })
    expect(fetch).toHaveBeenCalledTimes(2)
    const rows = await db
      .select({ action: auditLog.action })
      .from(auditLog)
      .where(
        inArray(auditLog.targetId, [
          `webhook.failed:${sameDay.sourceId}`,
          `webhook.failed:${marker}-concurrent:2026-12-05`,
        ]),
      )
    expect(rows.filter(({ action }) => action === 'operations.sent.webhook')).toHaveLength(2)
  } finally {
    finishFirst(new Response(null, { status: 204 }))
    await Promise.allSettled([first])
    fetch.mockRestore()
    await otherConsumer.close()
  }
})

it('每日心跳同一天并发重投只发一次，次日照发', async () => {
  const sameDay = {
    event: 'ops.heartbeat' as const,
    sourceId: `${marker}-heartbeat:2026-12-04`,
    delivered24h: 0,
    failed24h: 0,
    deadLetters: 0,
    lastDeliveredAt: null,
  }
  const otherConsumer = createDb(env.HYPERDRIVE)
  let finishFirst!: (response: Response) => void
  let started!: () => void
  const firstStarted = new Promise<void>((resolve) => {
    started = resolve
  })
  const firstResponse = new Promise<Response>((resolve) => {
    finishFirst = resolve
  })
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementationOnce(() => {
      started()
      return firstResponse
    })
    .mockImplementation(async () => new Response(null, { status: 204 }))
  const first = deliverOperations(db, sameDay)
  try {
    // 第一份还在发送时，同一天的第二份到达另一个消费者：不再发送
    await Promise.race([firstStarted, first])
    // 另一个消费者正在发：这次不发，交给队列稍后重试（不按成功确认）
    await expect(deliverOperations(otherConsumer, sameDay)).rejects.toMatchObject({
      code: 'OPERATIONS_DELIVERY_UNCONFIRMED',
    })
    expect(fetch).toHaveBeenCalledTimes(1)
    finishFirst(new Response(null, { status: 204 }))
    await first
    // 第一份送达后顺序重投同样不发
    await deliverOperations(otherConsumer, sameDay)
    expect(fetch).toHaveBeenCalledTimes(1)
    await deliverOperations(otherConsumer, {
      ...sameDay,
      sourceId: `${marker}-heartbeat:2026-12-05`,
    })
    expect(fetch).toHaveBeenCalledTimes(2)
    const rows = await db
      .select({ action: auditLog.action })
      .from(auditLog)
      .where(
        inArray(auditLog.targetId, [
          `ops.heartbeat:${sameDay.sourceId}`,
          `ops.heartbeat:${marker}-heartbeat:2026-12-05`,
        ]),
      )
    expect(rows.filter(({ action }) => action === 'operations.sent.webhook')).toHaveLength(2)
  } finally {
    finishFirst(new Response(null, { status: 204 }))
    await Promise.allSettled([first])
    fetch.mockRestore()
    await otherConsumer.close()
  }
})

it('每日心跳同一天并发重投时不同渠道各发一次', async () => {
  const event = {
    event: 'ops.heartbeat' as const,
    sourceId: `${marker}-heartbeat-channels:2026-12-04`,
    delivered24h: 0,
    failed24h: 0,
    deadLetters: 0,
    lastDeliveredAt: null,
  }
  const discord = 'https://discord.example.test/api/webhooks/1/heartbeat'
  settings['operations.discordWebhookUrl'] = discord
  const otherConsumer = createDb(env.HYPERDRIVE)
  let finishDiscord!: (response: Response) => void
  let started!: () => void
  const discordStarted = new Promise<void>((resolve) => {
    started = resolve
  })
  const discordResponse = new Promise<Response>((resolve) => {
    finishDiscord = resolve
  })
  let discordCalled = false
  // 第一个消费者先发 Discord 并卡住；另一个消费者同时处理同一天的心跳
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    // 只有第一次 Discord 请求卡住：没有认领时另一个消费者会再发一次 Discord，断言能直接看到第二次
    if (String(input).startsWith(discord) && !discordCalled) {
      discordCalled = true
      started()
      return discordResponse
    }
    return new Response(null, { status: 204 })
  })
  const calls = (prefix: string) =>
    fetch.mock.calls.filter(([input]) => String(input).startsWith(prefix)).length
  const first = deliverOperations(db, event)
  try {
    await Promise.race([discordStarted, first])
    // Discord 被第一个消费者占着：本次只发通用 webhook，Discord 交给重试
    await expect(deliverOperations(otherConsumer, event)).rejects.toMatchObject({
      code: 'OPERATIONS_DELIVERY_UNCONFIRMED',
    })
    finishDiscord(new Response(null, { status: 204 }))
    await first
    expect(calls(discord)).toBe(1)
    expect(calls('https://offline.example.test/operations')).toBe(1)
    const rows = await db
      .select({ action: auditLog.action })
      .from(auditLog)
      .where(eq(auditLog.targetId, `ops.heartbeat:${event.sourceId}`))
    const sent = rows
      .map(({ action }) => action)
      .filter((action) => action.startsWith('operations.sent.'))
    expect(sent.sort()).toEqual(['operations.sent.discord', 'operations.sent.webhook'])
  } finally {
    finishDiscord(new Response(null, { status: 204 }))
    await Promise.allSettled([first])
    fetch.mockRestore()
    delete settings['operations.discordWebhookUrl']
    await otherConsumer.close()
  }
})

it.each([429, 503])(
  'retries only a confirmed unsent daily webhook failure (HTTP %s)',
  async (status) => {
    const event = {
      event: 'webhook.failed' as const,
      sourceId: `${marker}-failed-${status}:2026-12-04`,
    }
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status }))
      .mockResolvedValue(new Response(null, { status: 204 }))
    try {
      await expect(deliverOperations(db, event)).rejects.toMatchObject({
        code:
          status === 429 ? 'OPERATIONS_WEBHOOK_DELIVERY_FAILED' : 'OPERATIONS_DELIVERY_UNCONFIRMED',
      })
      // 503：结果无法确认，同日不再发，返回「无法确认」交给队列记日志，不算送达
      expect(await deliverOperations(db, event)).toEqual({
        unconfirmed: status === 429 ? [] : ['webhook'],
      })
      expect(fetch).toHaveBeenCalledTimes(status === 429 ? 2 : 1)
      const rows = await db
        .select({ action: auditLog.action })
        .from(auditLog)
        .where(eq(auditLog.targetId, `webhook.failed:${event.sourceId}`))
      expect(
        rows.some(
          ({ action }) =>
            action ===
            (status === 429 ? 'operations.released.webhook' : 'operations.uncertain.webhook'),
        ),
      ).toBe(true)
    } finally {
      fetch.mockRestore()
    }
  },
)

it('发布过渡期：旧版来源键与新版同日只发一次，已有旧版送达记录也算，次日照发', async () => {
  const today = new Date().toISOString().slice(0, 10)
  const enqueuedAt = new Date(`${today}T12:00:00.000Z`)
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async () => new Response(null, { status: 204 }))
  try {
    const mixed = `${marker}-mixed`
    for (const sourceId of [`${mixed}:1`, `${mixed}:2`, `${mixed}:${today}`])
      await deliverOperations(
        db,
        normalizeOperationsEvent({ event: 'webhook.failed', sourceId }, enqueuedAt),
      )
    expect(fetch).toHaveBeenCalledTimes(1)

    // 旧版 Web + 旧版 jobs 当天已按「投递 ID:尝试次数」送达过
    const legacy = `${marker}-legacy`
    await db.insert(auditLog).values({
      action: 'operations.sent.webhook',
      targetType: 'operations_event',
      targetId: `webhook.failed:${legacy}:1`,
    })
    await deliverOperations(db, { event: 'webhook.failed', sourceId: `${legacy}:${today}` })
    expect(fetch).toHaveBeenCalledTimes(1)
    const tomorrow = new Date(Date.parse(`${today}T00:00:00.000Z`) + 86_400_000)
      .toISOString()
      .slice(0, 10)
    await deliverOperations(db, { event: 'webhook.failed', sourceId: `${legacy}:${tomorrow}` })
    expect(fetch).toHaveBeenCalledTimes(2)
  } finally {
    fetch.mockRestore()
  }
})

it('前一天的新格式积压在次日送达，不会压掉当天的告警', async () => {
  const today = new Date().toISOString().slice(0, 10)
  const yesterday = new Date(Date.parse(`${today}T00:00:00.000Z`) - 86_400_000)
    .toISOString()
    .slice(0, 10)
  const backlog = `${marker}-backlog`
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async () => new Response(null, { status: 204 }))
  try {
    // 昨天入队的消息今天才处理：送达审计的 created_at 是今天
    await deliverOperations(db, { event: 'webhook.failed', sourceId: `${backlog}:${yesterday}` })
    await deliverOperations(db, { event: 'webhook.failed', sourceId: `${backlog}:${today}` })
    expect(fetch).toHaveBeenCalledTimes(2)
  } finally {
    fetch.mockRestore()
  }
})

it('五次 429 之后第六次遇到 503：抛「无法确认」，交给队列按无法确认结束', async () => {
  const event = { event: 'webhook.failed' as const, sourceId: `${marker}-429x5:2026-12-04` }
  const fetch = vi.spyOn(globalThis, 'fetch')
  for (let i = 0; i < 5; i++) fetch.mockResolvedValueOnce(new Response(null, { status: 429 }))
  fetch.mockResolvedValueOnce(new Response(null, { status: 503 }))
  try {
    for (let i = 0; i < 5; i++)
      await expect(deliverOperations(db, event)).rejects.toMatchObject({
        code: 'OPERATIONS_WEBHOOK_DELIVERY_FAILED',
      })
    await expect(deliverOperations(db, event)).rejects.toMatchObject({
      code: 'OPERATIONS_DELIVERY_UNCONFIRMED',
      details: { unconfirmed: ['webhook'] },
    })
    expect(fetch).toHaveBeenCalledTimes(6)
  } finally {
    fetch.mockRestore()
  }
})

it('同一告警一个渠道无法确认、另一个渠道明确拒收：不按无法确认结束，照原策略交给死信', async () => {
  const event = { event: 'webhook.failed' as const, sourceId: `${marker}-mixed-fail:2026-12-04` }
  settings['operations.discordWebhookUrl'] = 'https://discord.example.test/api/webhooks/1/x'
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async (input) =>
      String(input).includes('discord')
        ? new Response(null, { status: 400 })
        : new Response(null, { status: 503 }),
    )
  try {
    const error = await deliverOperations(db, event).then(
      () => null,
      (e: unknown) => e,
    )
    expect(error).not.toBeNull()
    expect(error).not.toMatchObject({ code: 'OPERATIONS_DELIVERY_UNCONFIRMED' })
  } finally {
    fetch.mockRestore()
    delete settings['operations.discordWebhookUrl']
  }
})

it('缓存连续失败告警按类型与 UTC 日去重：多个进程同一天各报一次，只送达一条；次日再送', async () => {
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async () => new Response(null, { status: 204 }))
  try {
    const kind = `write-${marker}`
    for (let i = 0; i < 3; i++)
      await deliverOperations(db, {
        event: 'cache.failing',
        sourceId: `${kind}:2026-12-06`,
        count: 5,
        windowMinutes: 2,
      })
    expect(fetch).toHaveBeenCalledTimes(1)
    await deliverOperations(db, {
      event: 'cache.failing',
      sourceId: `${kind}:2026-12-07`,
      count: 5,
    })
    expect(fetch).toHaveBeenCalledTimes(2)
  } finally {
    fetch.mockRestore()
  }
})

/**
 * 让指定审计动作的写入出错：`after` 模拟数据库已提交、调用方却收到错误（复现「认领提交后、发送前中断」）；
 * `before` 模拟写入本身失败（复现「明确未发送后写释放记录失败」）。
 */
function failWrite(
  target: ReturnType<typeof createDb>,
  action: string,
  when: 'before' | 'after' = 'after',
) {
  const lost = () => new Error('connection lost after write')
  const wrap = (query: object): object =>
    new Proxy(query, {
      get(builder, key) {
        const value = Reflect.get(builder, key)
        if (key === 'then')
          return (_resolve: (v: unknown) => void, reject: (e: unknown) => void) =>
            (builder as PromiseLike<unknown>).then(() => reject(lost()), reject)
        return typeof value === 'function'
          ? (...args: unknown[]) => wrap(value.apply(builder, args))
          : value
      },
    })
  return new Proxy(target, {
    get(db, key) {
      const value = Reflect.get(db, key)
      if (key !== 'insert') return typeof value === 'function' ? value.bind(db) : value
      return (table: unknown) => {
        const builder = db.insert(table as typeof auditLog)
        return new Proxy(builder, {
          get(b, k) {
            const v = Reflect.get(b, k)
            if (k !== 'values') return typeof v === 'function' ? v.bind(b) : v
            return (row: { action?: string }) => {
              if (row.action === action && when === 'before') throw lost()
              const query = b.values(row as typeof auditLog.$inferInsert)
              return row.action === action ? wrap(query) : query
            }
          },
        })
      }
    },
  }) as typeof target
}

/** 把这条通知的认领往前推 3 分钟（超过失效时长 2 分钟）；审计表只追加，app 角色不能改，用迁移角色 */
async function ageClaims(targetId: string) {
  await migrator`update audit_log set created_at = created_at - interval '3 minutes'
    where target_id = ${targetId} and action like 'operations.claimed.%'`
}

const dailyEvents = [
  [
    '付款回调失败',
    { event: 'webhook.failed' as const, sourceId: `${marker}-stale-webhook:2026-12-04` },
  ],
  [
    '缓存告警',
    { event: 'cache.failing' as const, sourceId: `write-${marker}-stale:2026-12-04`, count: 5 },
  ],
  [
    '每日心跳',
    {
      event: 'ops.heartbeat' as const,
      sourceId: `${marker}-stale-heartbeat:2026-12-04`,
      delivered24h: 0,
      failed24h: 0,
      deadLetters: 0,
      lastDeliveredAt: null,
    },
  ],
] as const

describe.each(dailyEvents)('%s：认领后中断，同日仍能补发一次', (_label, base) => {
  it('认领提交后、发送前中断：有效期内交给重试不发，认领失效后补发，之后不再重复', async () => {
    const event = { ...base, sourceId: base.sourceId.replace('stale', 'stale-claim') }
    const targetId = `${event.event}:${event.sourceId}`
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => new Response(null, { status: 204 }))
    try {
      await expect(
        deliverOperations(failWrite(db, 'operations.claimed.webhook'), event),
      ).rejects.toThrow('connection lost after write')
      expect(fetch).not.toHaveBeenCalled()
      // 认领还在有效期内：不发，返回暂时失败让队列重试（不按成功确认）
      await expect(deliverOperations(db, event)).rejects.toMatchObject({
        code: 'OPERATIONS_DELIVERY_UNCONFIRMED',
      })
      expect(fetch).not.toHaveBeenCalled()
      await ageClaims(targetId)
      await deliverOperations(db, event)
      expect(fetch).toHaveBeenCalledTimes(1)
      await deliverOperations(db, event)
      expect(fetch).toHaveBeenCalledTimes(1)
    } finally {
      fetch.mockRestore()
    }
  })

  it('对方明确回 429 后写释放记录失败：交给重试，认领失效后补发一次', async () => {
    const event = { ...base, sourceId: base.sourceId.replace('stale', 'stale-release') }
    const targetId = `${event.event}:${event.sourceId}`
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockResolvedValue(new Response(null, { status: 204 }))
    try {
      await expect(
        deliverOperations(failWrite(db, 'operations.released.webhook', 'before'), event),
      ).rejects.toThrow('connection lost after write')
      expect(fetch).toHaveBeenCalledTimes(1)
      await expect(deliverOperations(db, event)).rejects.toMatchObject({
        code: 'OPERATIONS_DELIVERY_UNCONFIRMED',
      })
      expect(fetch).toHaveBeenCalledTimes(1)
      await ageClaims(targetId)
      await deliverOperations(db, event)
      expect(fetch).toHaveBeenCalledTimes(2)
      await deliverOperations(db, event)
      expect(fetch).toHaveBeenCalledTimes(2)
      const rows = await db
        .select({ action: auditLog.action })
        .from(auditLog)
        .where(eq(auditLog.targetId, targetId))
      expect(rows.filter(({ action }) => action === 'operations.sent.webhook')).toHaveLength(1)
    } finally {
      fetch.mockRestore()
    }
  })
})

import { auditLog, type Database } from '@saas/db'
import { afterEach, expect, it, vi } from 'vitest'
import { heartbeatEvent } from '../src/cron/operations-heartbeat.ts'
import {
  deliverOperations,
  parseOperationsMessage,
  sendOperationsChannel,
} from '../src/notifications/operations.ts'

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

const secret = 'sender-key-private'
const url = 'https://hooks.example.com/routines/private-routine?key=private-query'
const channels = {
  telegramBotToken: '',
  telegramChatId: '',
  discordWebhookUrl: '',
  webhookUrl: url,
  webhookSecret: secret,
}
const event = {
  event: 'refund.requested' as const,
  sourceId: 'refund-1',
  workspaceId: '01890a5d-ac96-774b-bcce-b302099a8057',
  amount: 199,
  currency: 'USD',
}

// 审计查询返回之前写入的记录（同一条通知），插入记录到 inserted，便于断言审计内容。
function fakeDb() {
  const inserted: { action: string }[] = []
  const db = {
    select: () => ({
      from: () => ({ where: async () => inserted.map(({ action }) => ({ action })) }),
    }),
    insert: (table: unknown) => ({
      values: async (value: { action: string }) => {
        expect(table).toBe(auditLog)
        inserted.push(value)
      },
    }),
  } as unknown as Database
  return { db, inserted }
}

it('通用 webhook 以 Bearer 认证 POST 结构化 JSON', async () => {
  const http = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 204 }))
  await sendOperationsChannel('webhook', channels, event)
  const [target, init] = http.mock.calls[0] ?? []
  expect(target).toBe(url)
  expect(init?.method).toBe('POST')
  expect(init?.redirect).toBe('manual')
  expect(init?.headers).toMatchObject({
    'content-type': 'application/json',
    authorization: `Bearer ${secret}`,
    'idempotency-key': 'refund.requested:refund-1',
  })
  expect(JSON.parse(String(init?.body))).toEqual({
    v: 1,
    id: 'refund.requested:refund-1',
    ...event,
    text: expect.stringContaining('New refund request'),
  })
})

it('密钥留空时不带 Authorization 头（接收端地址已含凭据）', async () => {
  // 两份凭据会被部分接收端以 400 拒收：留空必须完全不发该头，不能发空的 Bearer
  const http = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 204 }))
  await sendOperationsChannel('webhook', { ...channels, webhookSecret: '' }, event)
  const headers = (http.mock.calls[0]?.[1]?.headers ?? {}) as Record<string, string>
  expect(Object.keys(headers).map((key) => key.toLowerCase())).not.toContain('authorization')
  expect(headers['idempotency-key']).toBe('refund.requested:refund-1')
})

it('4xx（408、429 除外）是渠道配置错误：不可重试，且不暴露地址与密钥', async () => {
  for (const status of [400, 401, 404]) {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(null, { status }))
    const error = await sendOperationsChannel('webhook', channels, event).catch((e: unknown) => e)
    expect(error).toMatchObject({ code: 'OPERATIONS_WEBHOOK_REJECTED', status: 422 })
    expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toMatch(/private/)
  }
})

it('通用 webhook 的 408、429、5xx、重定向与网络异常都是 503，且不暴露地址与密钥', async () => {
  vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(new Response(null, { status: 408 }))
    .mockResolvedValueOnce(new Response(null, { status: 429 }))
    .mockResolvedValueOnce(new Response(null, { status: 500 }))
    .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: url } }))
    .mockRejectedValueOnce(new Error(`connect failed ${url} ${secret}`))
  for (let i = 0; i < 5; i++) {
    const error = await sendOperationsChannel('webhook', channels, event).catch((e: unknown) => e)
    expect(error).toMatchObject({ code: 'OPERATIONS_WEBHOOK_DELIVERY_FAILED', status: 503 })
    expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toMatch(/private/)
  }
})

it('没有地址时跳过通用 webhook（只有密钥也不投递），不发请求也不写审计', async () => {
  const http = vi.spyOn(globalThis, 'fetch')
  for (const partial of [{}, { 'operations.webhookSecret': secret }]) {
    settings.clear()
    for (const [key, value] of Object.entries(partial)) settings.set(key, value)
    const { db, inserted } = fakeDb()
    await deliverOperations(db, event)
    expect(inserted).toEqual([])
  }
  expect(http).not.toHaveBeenCalled()
})

it('投递成功后按渠道审计 operations.sent.webhook，审计与日志不含地址和密钥', async () => {
  settings.set('operations.webhookUrl', url)
  settings.set('operations.webhookSecret', secret)
  const logs = (['log', 'warn', 'error'] as const).map((level) =>
    vi.spyOn(console, level).mockImplementation(() => {}),
  )
  const http = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ ok: true }))
  const { db, inserted } = fakeDb()
  await deliverOperations(db, event)
  expect(http).toHaveBeenCalledTimes(1)
  expect(inserted).toEqual([
    {
      action: 'operations.sent.webhook',
      targetType: 'operations_event',
      targetId: 'refund.requested:refund-1',
      workspaceId: event.workspaceId,
    },
  ])
  const visible = JSON.stringify({ inserted, logs: logs.flatMap((spy) => spy.mock.calls) })
  expect(visible).not.toContain(secret)
  expect(visible).not.toContain('private-routine')
})

it('混合失败：拒收的渠道记下后不再请求，重试只试暂时失败的渠道，最后按拒收终止', async () => {
  const discordUrl = 'https://discord.com/api/webhooks/1/fixture'
  settings.set('operations.discordWebhookUrl', discordUrl)
  settings.set('operations.webhookUrl', url)
  let webhookCalls = 0
  const http = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    if (String(input).startsWith(discordUrl)) return new Response(null, { status: 401 })
    return new Response(null, { status: ++webhookCalls === 1 ? 503 : 204 })
  })
  const discordCalls = () =>
    http.mock.calls.filter(([input]) => String(input).startsWith(discordUrl)).length
  const { db, inserted } = fakeDb()
  // 第一次：Discord 拒收、Webhook 暂时失败 → 整条按暂时失败重试
  await expect(deliverOperations(db, event)).rejects.toMatchObject({
    code: 'OPERATIONS_WEBHOOK_DELIVERY_FAILED',
  })
  // 第二次：Discord 不再请求，Webhook 成功 → 只剩拒收，按永久失败终止
  await expect(deliverOperations(db, event)).rejects.toMatchObject({
    code: 'OPERATIONS_DISCORD_REJECTED',
    status: 422,
  })
  // 第三次（如被再次投递）：不发任何请求
  await expect(deliverOperations(db, event)).rejects.toMatchObject({
    code: 'OPERATIONS_DISCORD_REJECTED',
  })
  expect(discordCalls()).toBe(1)
  expect(webhookCalls).toBe(2)
  expect(inserted.map(({ action }) => action)).toEqual([
    'operations.rejected.discord',
    'operations.sent.webhook',
  ])
})

it('只配置地址（密钥留空）即算已配置并投递', async () => {
  settings.set('operations.webhookUrl', url)
  const http = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 204 }))
  const { db, inserted } = fakeDb()
  await deliverOperations(db, event)
  expect(http).toHaveBeenCalledTimes(1)
  expect(inserted).toMatchObject([{ action: 'operations.sent.webhook' }])
})

it('每日心跳的事件格式：只有计数与时间，webhook 载荷与文案都带四项统计', async () => {
  const stats = {
    delivered24h: 12,
    failed24h: 1,
    deadLetters: 3,
    lastDeliveredAt: '2026-12-03T10:15:02.123Z',
  }
  const heartbeat = heartbeatEvent(stats, new Date('2026-12-04T03:00:05Z'))
  expect(heartbeat).toEqual({ event: 'ops.heartbeat', sourceId: 'heartbeat:2026-12-04', ...stats })
  // 经事件队列投递：解析后字段原样保留
  expect(parseOperationsMessage({ v: 1, operations: [heartbeat] })?.operations).toEqual([heartbeat])
  const http = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 204 }))
  await sendOperationsChannel('webhook', { ...channels, webhookSecret: '' }, heartbeat)
  const body = JSON.parse(String(http.mock.calls[0]?.[1]?.body))
  expect(body).toEqual({
    v: 1,
    id: 'ops.heartbeat:heartbeat:2026-12-04',
    event: 'ops.heartbeat',
    sourceId: 'heartbeat:2026-12-04',
    delivered24h: 12,
    failed24h: 1,
    deadLetters: 3,
    lastDeliveredAt: '2026-12-03T10:15:02.123Z',
    text: [
      'Daily alert channel heartbeat (not an alert)',
      'Reference: heartbeat:2026-12-04',
      'Delivered (24h): 12',
      'Failed (24h): 1',
      'Dead letters: 3',
      'Last delivered: 2026-12-03T10:15:02.123Z',
    ].join('\n'),
  })
  // 从未送达时 lastDeliveredAt 为 null，文案写 never
  await sendOperationsChannel(
    'webhook',
    channels,
    heartbeatEvent({ ...stats, lastDeliveredAt: null }, new Date('2026-12-04T03:00:05Z')),
  )
  expect(JSON.parse(String(http.mock.calls[1]?.[1]?.body)).text).toContain('Last delivered: never')
})

it('心跳字段不合法时整条消息被拒', () => {
  for (const bad of [
    { delivered24h: -1 },
    { failed24h: 1.5 },
    { deadLetters: '3' },
    { lastDeliveredAt: 'yesterday' },
    { lastDeliveredAt: '2026-12-03' },
  ])
    expect(
      parseOperationsMessage({
        v: 1,
        operations: [{ event: 'ops.heartbeat', sourceId: 'heartbeat:2026-12-04', ...bad }],
      }),
    ).toBeNull()
})

it('缓存连续失败告警：解析通过，正文只有类型、次数和时间窗，不带键名或令牌', async () => {
  const message = parseOperationsMessage({
    v: 1,
    operations: [
      { event: 'cache.failing', sourceId: 'write:2026-12-06', count: 5, windowMinutes: 3 },
    ],
  })
  const cacheEvent = message?.operations[0]
  expect(cacheEvent).toEqual({
    event: 'cache.failing',
    sourceId: 'write:2026-12-06',
    count: 5,
    windowMinutes: 3,
  })
  const http = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 204 }))
  if (!cacheEvent) throw new Error('expected a cache event')
  await sendOperationsChannel('webhook', channels, cacheEvent)
  const body = JSON.parse(String(http.mock.calls[0]?.[1]?.body)) as { text: string }
  expect(body.text).toContain('Cache operations failing repeatedly (KV / Valkey)')
  expect(body.text).toContain('Reference: write:2026-12-06')
  expect(body.text).toContain('Count: 5')
  expect(body.text).toContain('Within: 3 min')
  expect(body.text).not.toMatch(/auth:|active-sessions-|[A-Za-z0-9]{32}/)
})

import { createExecutionContext, createMessageBatch, getQueueResult } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { submitRefundRequest } from '@saas/billing'
import { defineTemplateConfig } from '@saas/config'
import {
  auditLog,
  createDb,
  dbSettingStore,
  getSetting,
  member,
  organization,
  payment,
  plan,
  planPrice,
  purchase,
  refundRequest,
  scoped,
  setting,
  user,
} from '@saas/db'
import { DEFAULT_FREE_FEATURES } from '@saas/entitlements'
import { newId } from '@saas/shared'
import { withLogContext } from '@saas/shared/log'
import { eq, inArray } from 'drizzle-orm'
import { expect, it, vi } from 'vitest'
import { readOperationsChannels } from '../../jobs/src/notifications/operations.ts'
import { handleBillingBatch } from '../../jobs/src/queues/billing.ts'
import { runAdminAction } from '../src/features/admin/action.ts'
import {
  OPERATIONS_SETTING_KEYS,
  operationsSettingsInput,
  readOperationsSettings,
  writeOperationsSettings,
} from '../src/features/admin/settings-operations.ts'
import { enqueueRefundOperations } from '../src/features/notifications/operations.ts'
import { deleteStepUpSessions, stepUpSession } from './step-up-fixtures.ts'

it('将历史 JSONB 数字 chat ID 读取为 Telegram 通知和后台所用的字符串', async () => {
  const db = createDb(env.HYPERDRIVE)
  const store = dbSettingStore(db)
  const key = 'operations.telegramChatId'
  const original = await store.find(key)
  const numericChatId = -1001234567890
  try {
    await db
      .insert(setting)
      .values({ key, value: numericChatId })
      .onConflictDoUpdate({ target: setting.key, set: { value: numericChatId } })

    expect(await store.find(key)).toBe(numericChatId)
    expect(await getSetting({ store }, key)).toBe('-1001234567890')
    expect(await readOperationsChannels(db)).toMatchObject({ telegramChatId: '-1001234567890' })
    expect(await readOperationsSettings(db)).toMatchObject({ telegramChatId: '-1001234567890' })
  } finally {
    if (original === undefined) await db.delete(setting).where(eq(setting.key, key))
    else await db.update(setting).set({ value: original }).where(eq(setting.key, key))
  }
})

it('退款已提交成功，Telegram HTTP 超时只让消息重试，重投成功且日志与审计不泄密', async () => {
  const db = createDb(env.HYPERDRIVE)
  const migrator = createDb(env.HYPERDRIVE_MIGRATOR)
  const uid = newId(),
    ws = newId(),
    planId = newId(),
    priceId = newId(),
    purchaseId = newId(),
    pid = newId()
  const token = '123456:abcdefghijklmnopqrstuvwxyz_secret'
  const webhook = 'https://discord.com/api/webhooks/123456/discord_secret'
  const original = await db
    .select()
    .from(setting)
    .where(inArray(setting.key, [...OPERATIONS_SETTING_KEYS]))
  const logs = (['log', 'warn', 'error'] as const).map((level) =>
    vi.spyOn(console, level).mockImplementation(() => {}),
  )
  const http = vi.spyOn(globalThis, 'fetch')
  try {
    await db
      .insert(user)
      .values({ id: uid, name: 'Ops test', email: `${uid}@ops.test`, role: 'admin' })
    const session = await stepUpSession(db, uid)
    await db.insert(organization).values({ id: ws, name: 'Ops test', slug: ws })
    await db.insert(member).values({ id: newId(), userId: uid, organizationId: ws, role: 'owner' })
    await db.insert(plan).values({
      id: planId,
      key: planId,
      name: 'Ops credits',
      type: 'credit_pack',
      credits: 10,
      features: DEFAULT_FREE_FEATURES,
    })
    await db.insert(planPrice).values({
      id: priceId,
      planId,
      provider: 'stripe',
      providerPriceId: priceId,
      amount: 1000,
      currency: 'USD',
    })
    await scoped(db, ws).insert(purchase, {
      id: purchaseId,
      userId: uid,
      planId,
      planPriceId: priceId,
      provider: 'stripe',
      providerOrderId: purchaseId,
      amount: 1000,
      currency: 'USD',
    })
    await scoped(db, ws).insert(payment, {
      id: pid,
      provider: 'stripe',
      providerPaymentId: pid,
      purchaseId,
      kind: 'one_time',
      planPriceId: priceId,
      amount: 1000,
      currency: 'USD',
      paidAt: new Date(),
    })
    const input = operationsSettingsInput.parse({
      telegramBotToken: token,
      telegramChatId: '-123',
      discordWebhookUrl: webhook,
    })
    await runAdminAction(
      { db, admin: { id: uid }, ip: null, session },
      'setting.operations.update',
      (scope) => writeOperationsSettings(scope, input),
    )
    expect(await readOperationsSettings(db)).toEqual({
      telegramConfigured: true,
      telegramChatId: '-123',
      discordConfigured: true,
      webhookUrlConfigured: false,
      webhookSecretConfigured: false,
    })
    // 省略输入不会覆盖密钥；后台读接口始终只返回配置状态。
    await runAdminAction(
      { db, admin: { id: uid }, ip: null, session },
      'setting.operations.update',
      (scope) => writeOperationsSettings(scope, { telegramChatId: '-123' }),
    )
    const bodies: unknown[] = []
    const options = {
      db,
      providers: {},
      notify: async () => {},
      config: defineTemplateConfig({
        app: { name: 'Ops', url: 'http://localhost', supportEmail: 'help@ops.test' },
      }).billing,
    }
    const request = await submitRefundRequest(options, {
      userId: uid,
      workspaceId: ws,
      paymentId: pid,
      reason: 'Refund please',
      contactEmail: 'private@ops.test',
    })
    await withLogContext({ requestId: 'ops-request-123' }, () =>
      enqueueRefundOperations(
        db,
        {
          send: async (body) => {
            bodies.push(body)
          },
        },
        request,
      ),
    )
    expect(request.status).toBe('pending')
    expect(http).not.toHaveBeenCalled()
    expect(bodies).toEqual([
      {
        v: 1,
        requestId: 'ops-request-123',
        operations: [
          {
            event: 'refund.requested',
            sourceId: request.id,
            workspaceId: ws,
            amount: 1000,
            currency: 'USD',
          },
        ],
      },
    ])
    const enqueueAgain = vi.fn()
    const consume = async (attempts: number) => {
      const batch = createMessageBatch('events', [
        { id: 'ops-1', timestamp: new Date(), attempts, body: bodies[0] },
      ])
      await handleBillingBatch(batch, {
        config: { PAYMENT_MODE: 'test' },
        db: { business: () => db, public: () => db },
        cache: env.CACHE,
        emailQueue: {
          async send(body) {
            await env.EMAIL_QUEUE.send(body)
          },
          async sendBatch(messages) {
            await env.EMAIL_QUEUE.sendBatch(messages)
          },
        },
        eventsQueue: { send: enqueueAgain, sendBatch: vi.fn() },
      })
      return getQueueResult(batch, createExecutionContext())
    }
    // 每次投递依次尝试两个渠道，一个失败不挡另一个；有暂时失败就整条重试，已成功的渠道不再重发。
    // 第 1 次：Telegram 一直不响应，直到生产超时信号中止请求；Discord 暂时失败（503）。
    http
      .mockImplementationOnce(
        (_url, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error(`Timeout ${token}`)), {
              once: true,
            })
          }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
    const first = await consume(1)
    expect(first.explicitAcks).toEqual([])
    expect(first.retryMessages).toEqual([{ msgId: 'ops-1' }])
    // 发送失败仅重试当前消息，不投递新的告警而形成循环。
    http
      .mockRejectedValueOnce(new Error('persistent endpoint failure'))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
    expect((await consume(2)).retryMessages).toEqual([{ msgId: 'ops-1' }])
    expect(enqueueAgain).not.toHaveBeenCalled()
    expect((await scoped(db, ws).findById(refundRequest, request.id)).status).toBe('pending')
    // Telegram 成功并记审计；Discord 仍失败，整条重试
    http
      .mockResolvedValueOnce(Response.json({ ok: true }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
    expect((await consume(3)).retryMessages).toEqual([{ msgId: 'ops-1' }])
    expect(enqueueAgain).not.toHaveBeenCalled()
    // 只重发尚未成功的 Discord
    http.mockResolvedValueOnce(Response.json({ id: 'discord-message' }))
    expect((await consume(4)).explicitAcks).toEqual(['ops-1'])
    // 已成功的两个渠道在重投时都跳过。
    expect((await consume(5)).explicitAcks).toEqual(['ops-1'])
    expect(http).toHaveBeenCalledTimes(7)
    const discordBody = JSON.parse(String(http.mock.calls[6]?.[1]?.body))
    expect(discordBody.content).toContain(ws)
    expect(discordBody.content).toContain('1000 USD')
    expect(discordBody.allowed_mentions).toEqual({ parse: [] })
    const audit = await db.select().from(auditLog).where(eq(auditLog.actorUserId, uid))
    const visible = JSON.stringify({ audit, logs: logs.flatMap((spy) => spy.mock.calls) })
    expect(visible).not.toContain(token)
    expect(visible).not.toContain(webhook)
    expect(visible).not.toContain('private@ops.test')
    expect(visible).toContain('ops-request-123')
    await runAdminAction(
      { db, admin: { id: uid }, ip: null, session },
      'setting.operations.update',
      (scope) =>
        writeOperationsSettings(scope, {
          telegramChatId: '',
          telegramBotToken: null,
          discordWebhookUrl: null,
        }),
    )
    expect(await readOperationsSettings(db)).toEqual({
      telegramConfigured: false,
      telegramChatId: '',
      discordConfigured: false,
      webhookUrlConfigured: false,
      webhookSecretConfigured: false,
    })
  } finally {
    vi.restoreAllMocks()
    await db.delete(setting).where(inArray(setting.key, [...OPERATIONS_SETTING_KEYS]))
    if (original.length) await db.insert(setting).values(original)
    await migrator.delete(auditLog).where(eq(auditLog.actorUserId, uid))
    await migrator.delete(auditLog).where(eq(auditLog.workspaceId, ws))
    await scoped(db, ws).delete(refundRequest, undefined)
    await scoped(db, ws).delete(payment, undefined)
    await scoped(db, ws).delete(purchase, undefined)
    await db.delete(planPrice).where(eq(planPrice.id, priceId))
    await db.delete(plan).where(eq(plan.id, planId))
    await scoped(db, ws).delete(member, undefined)
    await db.delete(organization).where(eq(organization.id, ws))
    await deleteStepUpSessions(db)
    await db.delete(user).where(eq(user.id, uid))
  }
}, 15000)

it('通用 webhook 设置：拒绝非公网 HTTPS 地址，保存后只返回状态，审计脱敏且可清除', async () => {
  const db = createDb(env.HYPERDRIVE)
  const migrator = createDb(env.HYPERDRIVE_MIGRATOR)
  const uid = newId()
  const url = 'https://hooks.example.com/routines/private-routine?key=private-query'
  const secret = 'sender-key-private'
  const original = await db
    .select()
    .from(setting)
    .where(inArray(setting.key, [...OPERATIONS_SETTING_KEYS]))
  const parse = (webhookUrl: string) =>
    operationsSettingsInput.safeParse({ telegramChatId: '', webhookUrl }).success
  for (const bad of [
    'http://hooks.example.com/x',
    'https://127.0.0.1/x',
    'https://[::1]/x',
    'https://localhost/x',
    'https://svc.internal/x',
    'https://hooks.example.com:8443/x',
    'https://user:pass@hooks.example.com/x',
  ])
    expect(parse(bad), bad).toBe(false)
  expect(parse(url)).toBe(true)
  expect(
    operationsSettingsInput.safeParse({ telegramChatId: '', webhookSecret: 'has space key' })
      .success,
  ).toBe(false)
  try {
    await db.insert(user).values({
      id: uid,
      name: 'Ops webhook',
      email: `${uid}@ops.test`,
      role: 'admin',
    })
    // 运营通知设置均为密钥，保存需要重新验证（actions.registry.ts setting.operations.update）
    const session = await stepUpSession(db, uid)
    const save = (input: Parameters<typeof writeOperationsSettings>[1]) =>
      runAdminAction(
        { db, admin: { id: uid }, ip: null, session },
        'setting.operations.update',
        (scope) => writeOperationsSettings(scope, input),
      )
    await save(operationsSettingsInput.parse({ telegramChatId: '', webhookUrl: url }))
    expect(await readOperationsSettings(db)).toMatchObject({
      webhookUrlConfigured: true,
      webhookSecretConfigured: false,
    })
    await save(operationsSettingsInput.parse({ telegramChatId: '', webhookSecret: secret }))
    expect(await readOperationsSettings(db)).toMatchObject({
      webhookUrlConfigured: true,
      webhookSecretConfigured: true,
    })
    await save({ telegramChatId: '', webhookUrl: null, webhookSecret: null })
    expect(await readOperationsSettings(db)).toMatchObject({
      webhookUrlConfigured: false,
      webhookSecretConfigured: false,
    })
    const audit = await db.select().from(auditLog).where(eq(auditLog.actorUserId, uid))
    expect(audit.map((row) => row.targetId)).toEqual(
      expect.arrayContaining(['operations.webhookUrl', 'operations.webhookSecret']),
    )
    expect(JSON.stringify(audit)).not.toMatch(/private/)
  } finally {
    await db.delete(setting).where(inArray(setting.key, [...OPERATIONS_SETTING_KEYS]))
    if (original.length) await db.insert(setting).values(original)
    await migrator.delete(auditLog).where(eq(auditLog.actorUserId, uid))
    await deleteStepUpSessions(db)
    await db.delete(user).where(eq(user.id, uid))
  }
})

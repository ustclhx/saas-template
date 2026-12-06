// biome-ignore-all lint/plugin: 运营通知在后台跨空间消费，只访问系统审计标记与设置。
import { createHash } from 'node:crypto'
import { auditLog, type Database, dbSettingStore, getSetting } from '@saas/db'
import { AppError, isAppError } from '@saas/shared'
import { log } from '@saas/shared/log'
import { and, eq, gte, inArray, like, lt, ne, sql } from 'drizzle-orm'
import { operationsText } from './operations-copy.ts'

export interface OperationsEvent {
  event:
    | 'payment.succeeded'
    | 'refund.requested'
    | 'webhook.failed'
    | 'reconciliation.failed'
    | 'queue.dead_letter'
    | 'ops.bulk_job.guard_tripped'
    | 'admin.step_up.rescue'
    | 'ops.heartbeat'
    | 'cache.failing'
  sourceId: string
  workspaceId?: string
  amount?: number
  currency?: string
  /** 批量任务防护告警的计数（区间外行数等）；缓存告警触发判定的失败次数（阈值）；不含用户数据 */
  count?: number
  /** 缓存告警：触发判定的几次失败从第一次到最后一次的分钟数 */
  windowMinutes?: number
  /** 每日心跳（ops.heartbeat）：过去 24 小时成功送达次数（按渠道计） */
  delivered24h?: number
  /** 每日心跳：过去 24 小时最终投递失败（进入死信）的运营通知条数 */
  failed24h?: number
  /** 每日心跳：当前保存的死信条数（全部队列） */
  deadLetters?: number
  /** 每日心跳：最近一次成功送达的时间（ISO 8601 UTC）；从未送达时为 null */
  lastDeliveredAt?: string | null
}
export interface OperationsQueueMessage {
  v: 1
  operations: OperationsEvent[]
  requestId?: string
}

const events = new Set([
  'payment.succeeded',
  'refund.requested',
  'webhook.failed',
  'reconciliation.failed',
  'queue.dead_letter',
  'ops.bulk_job.guard_tripped',
  'admin.step_up.rescue',
  'ops.heartbeat',
  'cache.failing',
])
const COUNT_FIELDS = ['count', 'windowMinutes', 'delivered24h', 'failed24h', 'deadLetters'] as const
const isCount = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0
const isTimestamp = (value: unknown) =>
  value === null ||
  (typeof value === 'string' &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(value) &&
    Number.isFinite(Date.parse(value)))
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** 附加字段是可选的，旧版 billing 消息仍由原消费者处理。 */
export function parseOperationsMessage(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const input = value as Record<string, unknown>
  if (
    input.v !== 1 ||
    !Array.isArray(input.operations) ||
    !input.operations.length ||
    input.operations.length > 20
  )
    return null
  const operations: OperationsEvent[] = []
  for (const entry of input.operations) {
    if (!entry || typeof entry !== 'object') return null
    const e = entry as Record<string, unknown>
    if (
      typeof e.event !== 'string' ||
      !events.has(e.event) ||
      typeof e.sourceId !== 'string' ||
      !/^[\w:.-]{1,256}$/.test(e.sourceId) ||
      (e.workspaceId !== undefined &&
        (typeof e.workspaceId !== 'string' || !uuid.test(e.workspaceId))) ||
      (e.amount !== undefined && (!Number.isSafeInteger(e.amount) || (e.amount as number) < 0)) ||
      (e.currency !== undefined &&
        (typeof e.currency !== 'string' || !/^[A-Za-z]{3}$/.test(e.currency))) ||
      COUNT_FIELDS.some((key) => e[key] !== undefined && !isCount(e[key])) ||
      (e.lastDeliveredAt !== undefined && !isTimestamp(e.lastDeliveredAt))
    )
      return null
    operations.push({
      event: e.event as OperationsEvent['event'],
      sourceId: e.sourceId,
      ...(e.workspaceId === undefined ? {} : { workspaceId: e.workspaceId as string }),
      ...(e.amount === undefined ? {} : { amount: e.amount as number }),
      ...(e.currency === undefined ? {} : { currency: e.currency as string }),
      ...Object.fromEntries(
        COUNT_FIELDS.filter((key) => e[key] !== undefined).map((key) => [key, e[key] as number]),
      ),
      ...(e.lastDeliveredAt === undefined
        ? {}
        : { lastDeliveredAt: e.lastDeliveredAt as string | null }),
    })
  }
  const requestId =
    typeof input.requestId === 'string' && /^[\w-]{1,64}$/.test(input.requestId)
      ? input.requestId
      : undefined
  return { operations, requestId }
}

export interface OperationsChannels {
  telegramBotToken: string
  telegramChatId: string
  discordWebhookUrl: string
  webhookUrl: string
  webhookSecret: string
}
export async function readOperationsChannels(db: Database): Promise<OperationsChannels> {
  // 密钥不写 KV，只有发送端持有明文。
  const ctx = { store: dbSettingStore(db) }
  const [telegramBotToken, telegramChatId, discordWebhookUrl, webhookUrl, webhookSecret] =
    await Promise.all([
      getSetting(ctx, 'operations.telegramBotToken'),
      getSetting(ctx, 'operations.telegramChatId'),
      getSetting(ctx, 'operations.discordWebhookUrl'),
      getSetting(ctx, 'operations.webhookUrl'),
      getSetting(ctx, 'operations.webhookSecret'),
    ])
  // 与后台读取一致，保留数字形式 chat ID 的字符串契约。
  return {
    telegramBotToken,
    telegramChatId: String(telegramChatId),
    discordWebhookUrl,
    webhookUrl,
    webhookSecret,
  }
}

export type OperationsChannel = 'telegram' | 'discord' | 'webhook'

type OperationsFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal },
) => Promise<Response>
/**
 * 通用 webhook 的出站请求。Cloudflare 上用平台 fetch（出站经 Cloudflare 网络，不在部署主机的内网）；
 * 自托管启动时换成只连公网地址的实现（apps/jobs/src/node/public-fetch.ts）。Telegram 与 Discord 地址固定，不受影响。
 */
let webhookFetch: OperationsFetch = (url, init) => fetch(url, { ...init, redirect: 'manual' })
export function useWebhookFetch(fetchImpl: OperationsFetch) {
  webhookFetch = fetchImpl
}

/** 通用 webhook 有地址即投递，密钥可选 */
const configured = (channel: OperationsChannel, channels: OperationsChannels) =>
  channel === 'telegram'
    ? Boolean(channels.telegramBotToken && channels.telegramChatId)
    : channel === 'discord'
      ? Boolean(channels.discordWebhookUrl)
      : Boolean(channels.webhookUrl)

/**
 * 通用 webhook 的 JSON 契约：结构化字段供接收端解析，text 与聊天渠道文案一致；id 供接收端去重。
 * 密钥可选：接收端地址已含凭据时留空，不带 Authorization 头——同时带两份凭据会被部分接收端拒收。
 */
function webhookRequest(channels: OperationsChannels, event: OperationsEvent, text: string) {
  const id = `${event.event}:${event.sourceId}`
  return {
    url: channels.webhookUrl,
    headers: {
      'content-type': 'application/json',
      ...(channels.webhookSecret ? { authorization: `Bearer ${channels.webhookSecret}` } : {}),
      'idempotency-key': id,
    },
    body: { v: 1, id, ...event, text },
  }
}

/** 网络异常只暴露渠道和状态；异常文本可能带含 token 的请求 URL，不能透传。 */
export async function sendOperationsChannel(
  channel: OperationsChannel,
  channels: OperationsChannels,
  event: OperationsEvent,
  timeoutMs = 5000,
) {
  const text = operationsText(event)
  const request =
    channel === 'webhook'
      ? webhookRequest(channels, event, text)
      : {
          url:
            channel === 'telegram'
              ? `https://api.telegram.org/bot${channels.telegramBotToken}/sendMessage`
              : `${channels.discordWebhookUrl}?wait=true`,
          headers: { 'content-type': 'application/json' },
          body:
            channel === 'telegram'
              ? { chat_id: channels.telegramChatId, text }
              : { content: text, allowed_mentions: { parse: [] } },
        }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  let rejected: number | undefined
  let confirmedUnsent = false
  try {
    const init = {
      method: 'POST',
      signal: controller.signal,
      headers: request.headers,
      body: JSON.stringify(request.body),
    }
    // workerd 不支持 redirect: 'error'；manual 下 3xx 由 !response.ok 视为失败。
    const response =
      channel === 'webhook'
        ? await webhookFetch(request.url, init)
        : await fetch(request.url, { ...init, redirect: 'manual' })
    // 4xx（408、429 除外）是渠道配置错误（凭据、地址），重试不会变好：标记为不可重试，
    // 事件队列直接进死信，死信消费者也不再对同一坏渠道反复重投（events-dead-letter.ts）。
    if (response.status >= 400 && response.status < 500 && ![408, 429].includes(response.status))
      rejected = response.status
    if (!response.ok) {
      confirmedUnsent = response.status === 429
      throw new Error('HTTP failure')
    }
    if (channel === 'telegram') {
      const result = (await response.json()) as { ok?: boolean }
      if (!result.ok) {
        confirmedUnsent = result.ok === false
        throw new Error('API failure')
      }
    }
  } catch (error) {
    // 自托管上地址解析到本机、内网等非公网地址：同样是配置错误，不重试
    if (error instanceof Error && error.name === 'NonPublicAddressError') rejected = 0
    if (rejected !== undefined) {
      log.error('operations.channel_rejected', { channel, status: rejected })
      throw rejectedError(channel)
    }
    throw new AppError(
      `OPERATIONS_${channel.toUpperCase()}_DELIVERY_FAILED`,
      `Operations ${channel} delivery failed`,
      { status: 503, details: { confirmedUnsent } },
    )
  } finally {
    clearTimeout(timer)
  }
}

/** 渠道配置错误（4xx，408、429 除外）：重试无意义 */
export function isOperationsChannelRejected(error: unknown): boolean {
  return isAppError(error) && /^OPERATIONS_[A-Z]+_REJECTED$/.test(error.code)
}

/**
 * 多个失败合成一个：只要有暂时失败就按暂时失败抛出（消息重试，已成功的渠道凭审计标记不再重发）；
 * 全部是渠道拒收（配置错误）时抛出拒收，按终态处理。
 */
export function combinedOperationsFailure(errors: readonly unknown[]): unknown {
  return errors.find((error) => !isOperationsChannelRejected(error)) ?? errors[0]
}

const CHANNELS = ['telegram', 'discord', 'webhook'] as const
const sentAction = (channel: OperationsChannel) => `operations.sent.${channel}`
/** 渠道拒收（配置错误）也按通知、按渠道记下：重试时不再打扰这个坏渠道 */
const rejectedAction = (channel: OperationsChannel) => `operations.rejected.${channel}`

const releasedAction = (channel: OperationsChannel) => `operations.released.${channel}`
/** 发送结果无法确认（超时、断线、5xx）：保留认领，同日不再发；与送达（sent）分开记 */
const uncertainAction = (channel: OperationsChannel) => `operations.uncertain.${channel}`

const UTC_DAY = /^\d{4}-\d{2}-\d{2}$/

/**
 * 旧版 Web 的付款失败告警来源键是「投递 ID:尝试次数」。发布过渡期（先发 jobs、Web 还是旧版，或旧消息积压）
 * 在队列入口统一换成「投递 ID:消息入队的 UTC 日期」，让新旧格式同日共用一个去重键。
 */
export function normalizeOperationsEvent(
  event: OperationsEvent,
  enqueuedAt: Date,
): OperationsEvent {
  if (event.event !== 'webhook.failed') return event
  const match = /^(.+):(\d+)$/.exec(event.sourceId)
  if (!match?.[1]) return event
  return { ...event, sourceId: `${match[1]}:${enqueuedAt.toISOString().slice(0, 10)}` }
}

/** 单条通知的投递结果：无法确认的渠道不算送达，由队列单独记日志 */
export interface OperationsDelivery {
  unconfirmed: OperationsChannel[]
}

/**
 * 认领超过这个时长仍没有任何结果记录（送达、拒收、释放、无法确认）时视为失效：认领提交后、发送前进程中断，
 * 或明确未发送后写释放记录失败。单次发送超时 5 秒，取宽松得多的 2 分钟；事件队列重试间隔 30、60、120、240、480 秒，
 * 第三次重试时已超过它，同日能补发。
 */
export const OPERATIONS_CLAIM_STALE_SECONDS = 120

function claimId(
  targetId: string,
  channel: OperationsChannel,
  attempt: number,
  kind: 'claim' | 'release' = 'claim',
): string {
  const hash = createHash('sha256')
    .update(JSON.stringify([`operations.${kind}`, targetId, channel, attempt]))
    .digest('hex')
  const day = Date.parse(targetId.slice(-10))
  const time = (Number.isFinite(day) ? day : 0).toString(16).padStart(12, '0')
  return `${time.slice(0, 8)}-${time.slice(8)}-7${hash.slice(0, 3)}-8${hash.slice(3, 6)}-${hash.slice(6, 18)}`
}

function rejectedError(channel: OperationsChannel) {
  return new AppError(
    `OPERATIONS_${channel.toUpperCase()}_REJECTED`,
    `Operations ${channel} rejected the request; check the channel configuration`,
    { status: 422 },
  )
}

function claimPendingError(channel: OperationsChannel) {
  return new AppError(
    'OPERATIONS_DELIVERY_PENDING',
    `Operations ${channel} delivery is claimed by another attempt`,
    { status: 503 },
  )
}

/**
 * 按「日期 + 渠道」原子认领一次发送机会。返回 `claimed` 时由本次发送；`sent` 是另一个消费者已送达；
 * `uncertain` 是之前发送结果无法确认（当天不再发）；`pending` 是认领还在有效期内且没有结果（另一个消费者正在发，
 * 或刚中断），交给队列重试。认领超过 {@link OPERATIONS_CLAIM_STALE_SECONDS} 秒仍没有结果时视为失效：
 * 写一条固定主键的释放记录（多个消费者同时恢复只写一条）推进序号，再重新认领。
 */
async function claimDaily(
  db: Database,
  record: (action: string) => typeof auditLog.$inferInsert,
  targetId: string,
  channel: OperationsChannel,
  attempt: number,
): Promise<'claimed' | 'sent' | 'uncertain' | 'pending'> {
  const insertClaim = async (n: number) =>
    (
      await db
        .insert(auditLog)
        .values({ ...record(`operations.claimed.${channel}`), id: claimId(targetId, channel, n) })
        .onConflictDoNothing({ target: auditLog.id })
        .returning({ id: auditLog.id })
    ).length > 0
  if (await insertClaim(attempt)) return 'claimed'
  // 认领冲突：重新读这一渠道的结果（开头读到的可能已过时）
  const outcomes = (
    await db
      .select({ action: auditLog.action })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.targetId, targetId),
          inArray(auditLog.action, [
            sentAction(channel),
            uncertainAction(channel),
            releasedAction(channel),
          ]),
        ),
      )
  ).map(({ action }) => action)
  if (outcomes.includes(sentAction(channel))) return 'sent'
  if (outcomes.includes(uncertainAction(channel))) return 'uncertain'
  // 开头读完之后别的消费者已释放并推进了序号：按旧序号恢复会多推进一次，交给重试按新序号认领
  if (outcomes.filter((action) => action === releasedAction(channel)).length !== attempt)
    return 'pending'
  const [held] = await db
    .select({
      stale: sql<boolean>`${auditLog.createdAt} < now() - make_interval(secs => ${OPERATIONS_CLAIM_STALE_SECONDS})`,
    })
    .from(auditLog)
    .where(eq(auditLog.id, claimId(targetId, channel, attempt)))
  // 认领仍在有效期内：另一个消费者可能正在发，交给重试
  if (!held?.stale) return 'pending'
  await db
    .insert(auditLog)
    .values({
      ...record(releasedAction(channel)),
      id: claimId(targetId, channel, attempt, 'release'),
      meta: { reason: 'stale_claim' },
    })
    .onConflictDoNothing({ target: auditLog.id })
  log.warn('operations.claim_recovered', { targetId, channel, attempt })
  return (await insertClaim(attempt + 1)) ? 'claimed' : 'pending'
}

/**
 * 各渠道分别投递、分别记录结果：一个渠道失败不影响其他渠道收到这条通知。成功和拒收（4xx，408、429 除外）
 * 都按通知、按渠道写审计；各渠道按自己的发送结果决定是否重试。全部渠道都试过之后，
 * 有暂时失败就整条重试；只剩拒收（含之前记下的）就按终态处理，进入持久死信。
 * 告警本身的失败由死信消费者独立重试，同样只重试暂时失败的渠道。
 */
export async function deliverOperations(
  db: Database,
  event: OperationsEvent,
): Promise<OperationsDelivery> {
  const channels = await readOperationsChannels(db)
  const targetId = `${event.event}:${event.sourceId}`
  // 按日去重的通知：同一来源每个渠道每个 UTC 日一条（来源编号末尾是日期）。发送前按「日期 + 渠道」原子认领，
  // 并发重投时只有一个消费者发送；每日心跳同样按日只发一次
  const daily =
    event.event === 'webhook.failed' ||
    event.event === 'cache.failing' ||
    event.event === 'ops.heartbeat'
  const recorded = await db
    .select({ action: auditLog.action })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.targetId, targetId),
        inArray(auditLog.action, [
          ...CHANNELS.map(sentAction),
          ...CHANNELS.map(rejectedAction),
          ...(daily ? [...CHANNELS.map(releasedAction), ...CHANNELS.map(uncertainAction)] : []),
        ]),
      ),
    )
  const actions = new Set(recorded.map(({ action }) => action))
  const separator = event.sourceId.lastIndexOf(':')
  const day = event.sourceId.slice(separator + 1)
  if (event.event === 'webhook.failed' && separator > 0 && UTC_DAY.test(day)) {
    // 升级当天旧版已按「投递 ID:尝试次数」送达过的渠道，同日也算已送达
    const start = new Date(`${day}T00:00:00.000Z`)
    const legacy = await db
      .select({ action: auditLog.action, targetId: auditLog.targetId })
      .from(auditLog)
      .where(
        and(
          like(auditLog.targetId, `${event.event}:${event.sourceId.slice(0, separator)}:%`),
          ne(auditLog.targetId, targetId),
          inArray(auditLog.action, CHANNELS.map(sentAction)),
          gte(auditLog.createdAt, start),
          lt(auditLog.createdAt, new Date(start.getTime() + 86_400_000)),
        ),
      )
    // 只认旧格式「投递 ID:尝试次数」（后缀为纯数字）；前一天的新格式键不能压掉当天的告警
    const prefix = `${event.event}:${event.sourceId.slice(0, separator)}:`
    for (const row of legacy)
      if (row.targetId?.startsWith(prefix) && /^\d+$/.test(row.targetId.slice(prefix.length)))
        actions.add(row.action)
  }
  const unconfirmed: OperationsChannel[] = []
  const uncertain: OperationsChannel[] = []
  const record = (action: string) => ({
    action,
    targetType: 'operations_event',
    targetId,
    ...(event.workspaceId ? { workspaceId: event.workspaceId } : {}),
  })
  const transient: unknown[] = []
  const rejected: unknown[] = []
  for (const channel of CHANNELS) {
    if (!configured(channel, channels)) continue
    if (actions.has(sentAction(channel))) continue
    if (actions.has(rejectedAction(channel))) {
      rejected.push(rejectedError(channel))
      continue
    }
    if (daily) {
      // 已登记的投递 ID 和 UTC 日来自 sourceId，渠道与事件一起决定认领主键。
      // 审计只追加。明确未发送时用释放记录推进认领序号，次日则自然换键。
      const attempt = recorded.filter(({ action }) => action === releasedAction(channel)).length
      const claim = await claimDaily(db, record, targetId, channel, attempt)
      // 之前发送结果无法确认：当天不再发，也不算送达
      if (claim === 'uncertain') {
        unconfirmed.push(channel)
        continue
      }
      // 另一个消费者正在发，或认领后中断但还没到失效时长：这次不发，交给队列稍后重试，不按成功确认
      if (claim === 'pending') {
        uncertain.push(channel)
        transient.push(claimPendingError(channel))
        continue
      }
      if (claim === 'sent') continue
    }
    try {
      await sendOperationsChannel(channel, channels, event)
    } catch (error) {
      if (isOperationsChannelRejected(error)) {
        await db.insert(auditLog).values(record(rejectedAction(channel)))
        rejected.push(error)
      } else {
        if (daily) {
          // 超时、断线、服务端异常或进程退出时无法知道接收端是否已收下，保留认领避免重复。
          const action =
            isAppError(error) && error.details?.confirmedUnsent
              ? releasedAction(channel)
              : uncertainAction(channel)
          await db.insert(auditLog).values(record(action))
          if (action === uncertainAction(channel)) uncertain.push(channel)
        }
        transient.push(error)
      }
      continue
    }
    await db.insert(auditLog).values(record(sentAction(channel)))
  }
  // 暂时失败全是「结果无法确认」时单独标出：队列到了重试上限按无法确认结束，不进死信
  // 有渠道明确拒收时照原策略（拒收进死信），不能被别的渠道的「无法确认」一起确认掉
  if (transient.length && uncertain.length === transient.length && rejected.length === 0)
    throw new AppError('OPERATIONS_DELIVERY_UNCONFIRMED', 'Operations delivery is unconfirmed', {
      status: 503,
      details: { unconfirmed: uncertain },
    })
  if (transient.length) throw transient[0]
  if (rejected.length) throw rejected[0]
  return { unconfirmed }
}

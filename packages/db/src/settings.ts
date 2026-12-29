import { AppError, backfillCache, type CacheBackfillBackground } from '@saas/shared'
import { log } from '@saas/shared/log'
import { eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import type { Database } from './client.ts'
import { setting } from './schema/platform.ts'
import { defineSetting, type SettingDefinition } from './setting-definition.ts'
import projectSettings from './settings.project.ts'

const domain = z
  .string()
  .trim()
  .toLowerCase()
  .transform((value) => value.replace(/\.$/, ''))
  .pipe(
    z
      .string()
      .max(253)
      .regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/),
  )

// 仅允许 Discord 的 HTTPS Webhook，运行时设置不能成为任意出站请求的入口。
const normalizedDiscordUrl = z.url({ normalize: true })
const discordWebhookUrl = z.url().refine((value) => {
  const parsed = normalizedDiscordUrl.safeParse(value)
  return (
    parsed.success &&
    /^https:\/\/discord(?:app)?\.com\/api\/webhooks\/\d+\/[A-Za-z0-9_-]+\??#?$/.test(parsed.data)
  )
})

/**
 * 通用 webhook 无法限定服务商域名：只允许公网 HTTPS 域名的默认端口，拒绝 IP 字面量、本机与内网后缀。
 * 后台表单与管理员 MCP 写入都按此校验，运行时设置不能成为任意出站请求的入口。
 */
const publicHttpsUrl = z
  .url()
  .max(2048)
  .refine((value) => {
    // packages/db 不带 DOM / Node 类型，按文本拆出主机：不允许用户信息（@）、端口（:）与片段（#）
    const host = /^https:\/\/([^/?#@:]+)(?:[/?][^#]*)?$/i.exec(value)?.[1]?.toLowerCase()
    return (
      host !== undefined &&
      /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host) &&
      !/(^|\.)(localhost|local|internal|localdomain|home|lan|corp|intranet)$/.test(host)
    )
  })

export const templateSettings = {
  'auth.signupEnabled': defineSetting({
    schema: z.boolean(),
    default: true,
    description: '是否开放注册',
  }),
  'credits.dailyAmount': defineSetting({
    schema: z.number().int().min(1).max(2147483647),
    default: 10,
    description: '每日可领取的赠送积分',
  }),
  'credits.dailyMaxDaysPerMonth': defineSetting({
    schema: z.number().int().min(1).max(31),
    default: 10,
    description: '每月最多可领每日赠送积分的天数',
  }),
  'credits.dailyExpiryDays': defineSetting({
    schema: z.number().int().min(1).max(365),
    default: 7,
    description: '每日赠送积分的有效天数',
  }),
  'credits.dailyRequireVerifiedEmail': defineSetting({
    schema: z.boolean(),
    default: true,
    description: '领取每日赠送积分是否要求验证邮箱',
  }),
  'ai.mediaUncertainWaitSeconds': defineSetting({
    schema: z.number(),
    default: 3600,
    description: '媒体提交结果不确定时等待已验签回调的秒数，仍受任务期限约束',
  }),
  // db 不依赖 ai，这里只校验形状；未登记的服务商 ID 由 web 写入路径按登记表拒绝（add-media-provider-fallback D9）。
  'ai.mediaProviders': defineSetting({
    schema: z
      .array(z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/))
      .max(32)
      .transform((ids) => [...new Set(ids)])
      .nullable(),
    default: null,
    description:
      '启用的媒体服务商 ID 列表；null 表示沿用 template.config.ts 的 plugins.media.providers',
  }),
  'site.announcement': defineSetting({
    schema: z.string().trim().max(2000),
    default: '',
    description: '站点公告，空字符串表示隐藏',
  }),
  'billing.signupBonusDomainBlacklist': defineSetting({
    schema: z
      .array(domain)
      .max(1000)
      .transform((domains) => [...new Set(domains)]),
    default: [],
    description: '不发放注册赠送积分的邮箱域名列表，每项填写域名',
  }),
  // 不接受 0：停发注册赠送用 billing.signupBonusCredits = 0，避免把「不限」误填成「一份不发」
  'billing.signupBonusPerNetwork': defineSetting({
    schema: z.number().int().min(1).max(10_000).nullable(),
    default: 3,
    description: '同一网络 30 天内最多发放的注册赠送份数，null 表示不限',
  }),
  'operations.telegramBotToken': defineSetting({
    schema: z.string().regex(/^(?:\d+:[A-Za-z0-9_-]{20,200})?$/),
    default: '',
    description: '运营通知使用的 Telegram Bot 令牌，空字符串表示清除',
    secret: true,
  }),
  'operations.telegramChatId': defineSetting({
    schema: z.union([z.string(), z.number().int().transform(String)]).pipe(
      z
        .string()
        .trim()
        .max(100)
        .regex(/^(?:-?\d+|@[A-Za-z0-9_]+)?$/),
    ),
    default: '',
    description: '接收运营通知的 Telegram 对话 ID',
  }),
  'operations.discordWebhookUrl': defineSetting({
    schema: z.union([z.literal(''), discordWebhookUrl]),
    default: '',
    description:
      '运营通知使用的 HTTPS Webhook URL，支持 discord.com 和 discordapp.com，空字符串表示清除',
    secret: true,
  }),
  /** 通用 HTTPS webhook（如运维 bot）；有地址即投递，填了密钥才以 Bearer 发送。 */
  'operations.webhookUrl': defineSetting({
    schema: z.union([z.literal(''), publicHttpsUrl]),
    default: '',
    description: '运营通知使用的通用 HTTPS Webhook 地址，有地址即投递，空字符串表示清除',
    secret: true,
  }),
  'operations.webhookSecret': defineSetting({
    // 作为 Bearer 放入请求头，只接受可见 ASCII。
    schema: z.union([z.literal(''), z.string().regex(/^[\x21-\x7E]{8,512}$/)]),
    default: '',
    description: '通用 Webhook 的可选 Bearer 密钥，地址已含凭据时留空，空字符串表示清除',
    secret: true,
  }),
  'ai.freeFailures': defineSetting({
    schema: z.object({
      count: z.number().int().min(0).max(1000),
      windowSeconds: z
        .number()
        .int()
        .min(60)
        .max(7 * 24 * 3600),
    }),
    default: { count: 3, windowSeconds: 3600 },
    description: '同一工作区在滚动窗口内无可见正文失败的免费次数',
  }),
}

type StaticDefinitions = typeof templateSettings & typeof projectSettings
export type SettingValues = {
  [K in keyof StaticDefinitions]: z.output<StaticDefinitions[K]['schema']>
}

export type SettingKey = keyof SettingValues
export type DailyCreditSettingKey = Extract<keyof typeof templateSettings, `credits.daily${string}`>

type NamedSettingDefinition = SettingDefinition & {
  readonly key: string
  readonly jsonSchema: z.core.JSONSchema.BaseSchema
}
const definitions = new Map<string, NamedSettingDefinition>()

/** 启动时合并扩展定义。整批验证后登记，避免冲突时只注册部分设置。 */
export function registerSettingDefinitions(group: Readonly<Record<string, SettingDefinition>>) {
  const entries = Object.entries(group)
  for (const [key, definition] of entries) {
    if (definitions.has(key)) throw new Error(`Duplicate runtime setting: ${key}`)
    if (!definition.schema.safeParse(definition.default).success) {
      throw new Error(`Invalid default for runtime setting: ${key}`)
    }
  }
  for (const [key, definition] of entries) {
    definitions.set(key, {
      ...definition,
      key,
      get jsonSchema() {
        return z.toJSONSchema(definition.schema, { io: 'input' })
      },
    })
  }
}

registerSettingDefinitions(templateSettings)
registerSettingDefinitions(projectSettings)

export const settingDefaults = Object.fromEntries(
  listSettingDefinitions().map(({ key, default: value }) => [key, value]),
) as SettingValues

/** JSON Schema 描述输入形态，写入时仍须执行 Zod 校验。 */
export function listSettingDefinitions(): readonly NamedSettingDefinition[] {
  return [...definitions.values()]
}

export function getSettingDefinition(key: string): NamedSettingDefinition | undefined {
  return definitions.get(key)
}

/** 校验并返回可写入的值，错误消息只包含键名。 */
export function validateSettingValue<K extends SettingKey>(key: K, value: unknown): SettingValues[K]
export function validateSettingValue(key: string, value: unknown): unknown
export function validateSettingValue(key: string, value: unknown): unknown {
  const definition = definitions.get(key)
  if (!definition) throw new AppError('UNKNOWN_SETTING', `Unknown runtime setting: ${key}`)
  const result = definition.schema.safeParse(value)
  if (!result.success)
    throw new AppError('INVALID_SETTING_VALUE', `Invalid runtime setting: ${key}`)
  return result.data
}

/** 数据库/KV 与后台输入共用边界，避免绕过表单后发放非法额度。 */
export function isValidDailyCreditSetting<K extends DailyCreditSettingKey>(
  key: K,
  value: unknown,
): value is SettingValues[K] {
  return templateSettings[key].schema.safeParse(value).success
}

/** 读取设置的来源：返回表中该项的值，不存在时返回 `undefined`。 */
export interface SettingStore {
  find(key: string): Promise<unknown>
}

/**
 * 设置缓存，生产中由 KV 实现（`KVNamespace` 结构兼容）。
 * 缓存内容是 JSON 包装：`{"v": 值}` 表示表中存在，`{}` 表示表中缺失，两种结果都缓存。
 */
export interface SettingCache {
  get(key: string): Promise<string | null>
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>
}

export interface SettingsContext {
  store: SettingStore
  cache?: SettingCache | undefined
  /** 有后台任务能力时缓存回填不阻塞读取（公告有 500 ms 截止，同键限流重试从 1 秒起）。 */
  background?: CacheBackfillBackground | undefined
}

/** KV 允许的最小 TTL 为 60 秒；后台修改设置后最多 60 秒生效。 */
export const SETTING_CACHE_TTL_SECONDS = 60

const cacheKey = (key: string) => `setting:${key}`

export function dbSettingStore(db: Pick<Database, 'select'>): SettingStore {
  return {
    async find(key) {
      const rows = await db
        // postgres.js 已解析 JSON，避免 ORM 将字符串标量再次解码成布尔或数字。
        .select({ value: sql<unknown>`${setting.value}` })
        .from(setting)
        .where(eq(setting.key, key))
        .limit(1)
      return rows[0]?.value
    },
  }
}

export async function getSetting<K extends SettingKey>(
  ctx: SettingsContext,
  key: K,
): Promise<SettingValues[K]> {
  return (await getSettingValue(ctx, key)) as SettingValues[K]
}

/** 供按字符串键读取的调用方使用，包括运行时注册的功能模型设置。 */
export async function getSettingValue(ctx: SettingsContext, key: string): Promise<unknown> {
  if (!definitions.has(key)) throw new RangeError(`Unknown runtime setting: ${key}`)
  const cached = await ctx.cache?.get(cacheKey(key))
  if (cached != null) {
    return resolveStoredSetting(key, (JSON.parse(cached) as { v?: unknown }).v).value
  }
  const value = await ctx.store.find(key)
  const resolved = resolveStoredSetting(key, value)
  // 缓存只是加速：写失败（含同键 429 限流，扫描突发时几十个并发请求同时回填同一键）不能丢掉
  // 已从数据库查到的值，只记日志，下一次请求再查库。日志不带键值。
  const cache = ctx.cache
  if (cache)
    await backfillCache(
      () =>
        cache.put(cacheKey(key), JSON.stringify(value === undefined ? {} : { v: value }), {
          expirationTtl: SETTING_CACHE_TTL_SECONDS,
        }),
      {
        background: ctx.background,
        onError: (error) =>
          log.warn('runtime_setting.cache_write_failed', {
            key,
            error: error instanceof AppError ? error.code : 'unknown',
          }),
      },
    )
  return resolved.value
}

/**
 * 设置值的来源：`database` 为表中合法的值，`default` 为表中缺失，
 * `fallback` 为表中的值不符合当前定义（如项目收紧了 schema）而改用代码默认值。
 */
export type SettingSource = 'database' | 'default' | 'fallback'

// 同一 isolate / 进程内每个键只告警一次，避免缓存命中的每次读取都刷日志
const warnedInvalidKeys = new Set<string>()

/**
 * 读取边界：把已存值（`undefined` 表示缺失）解析为可用值。已存值不符合当前定义时回落默认值并记
 * 结构化告警，只记键名不记值（密钥项也走这里）；写入路径仍用 validateSettingValue 严格拒绝。
 */
export function resolveStoredSetting(
  key: string,
  stored: unknown,
): { value: unknown; source: SettingSource } {
  const definition = definitions.get(key)
  if (!definition) throw new RangeError(`Unknown runtime setting: ${key}`)
  if (stored !== undefined) {
    const result = definition.schema.safeParse(stored)
    if (result.success) return { value: result.data, source: 'database' }
    if (!warnedInvalidKeys.has(key)) {
      warnedInvalidKeys.add(key)
      log.warn('runtime_setting.invalid_stored_value', {
        key,
        scope: 'global',
        fallback: 'default',
      })
    }
  }
  // 默认值在登记时已通过校验
  return {
    value: definition.schema.parse(definition.default),
    source: stored === undefined ? 'default' : 'fallback',
  }
}

/** 测试用：重置「每键只告警一次」的记录。 */
export function resetInvalidSettingWarnings() {
  warnedInvalidKeys.clear()
}

import { createDb, type HyperdriveBinding } from '@saas/db'
import {
  AppError,
  isRetryGiveUpError,
  isWorkersTransientMessage,
  type RetryClassification,
  type RetryTransientOptions,
  retryTransient,
} from '@saas/shared'
import { log, newRequestId } from '@saas/shared/log'
import type {
  BackgroundTasks,
  ConfigScalar,
  DatabaseAccess,
  KeyValueStore,
  PlatformEnv,
  RateLimiter,
  RequestMetadata,
} from '../index.ts'

export * from './queue.ts'
export * from './scheduler.ts'
export * from './workflow.ts'

/** app 先用自己的 schema 校验，再显式挑选标量；不把原始 env/bindings 交给业务。 */
export function createCloudflareEnv<C extends { [K in keyof C]: ConfigScalar }>(
  config: C,
  capabilities: PlatformEnv['capabilities'],
): PlatformEnv<C> {
  return { config, capabilities }
}

/** 必须在每个请求/事件内创建；闭包只复用该次调用的客户端，不调用 sql.end。 */
export function createCloudflareDatabase(bindings: {
  HYPERDRIVE: HyperdriveBinding
  HYPERDRIVE_CACHED: HyperdriveBinding
}): DatabaseAccess {
  let business: ReturnType<typeof createDb> | undefined
  let publicData: ReturnType<typeof createDb> | undefined
  return {
    business: () => (business ??= createDb(bindings.HYPERDRIVE)),
    public: () => (publicData ??= createDb(bindings.HYPERDRIVE_CACHED)),
  }
}

/**
 * KV 写入/删除错误分类。同键 1 秒内多次写入抛出 `KV PUT failed: 429 Too Many Requests`，官方建议指数退避重试
 * （https://developers.cloudflare.com/kv/api/write-key-value-pairs/ 、
 * https://developers.cloudflare.com/kv/platform/limits/ ，2026-11-25）；5xx、网络中断与内部错误按临时错误重试；
 * 其余（参数错误等 4xx、无法识别）不重试。
 */
export function classifyKvError(error: unknown): RetryClassification {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  const status = /^KV \w+ failed: (\d{3})\b/.exec(message)?.[1]
  if (status === '429') return { category: 'sameKeyRateLimit', code: status }
  if (status?.startsWith('5')) return { category: 'transient', code: status }
  if (status) return { category: 'fatal', code: status }
  if (isWorkersTransientMessage(message)) return { category: 'transient', code: 'network' }
  return { category: 'fatal' }
}

/** KV 同一个键每秒只许写一次（https://developers.cloudflare.com/kv/platform/limits/ ，2026-11-25）。 */
const SAME_KEY_WRITE_WINDOW_MS = 1000
const TRACKED_KEYS_LIMIT = 256

type KvAdapterOptions = Pick<RetryTransientOptions, 'sleep' | 'random'> & {
  /** 测试注入；默认 Date.now。 */
  readonly now?: () => number
}

/**
 * 同键限流的可确认信号。Workers 运行时对 KV 写入失败只给 HTTP 状态和状态文字
 * （workerd `KV PUT failed: 429 Too Many Requests`），同键限流与账户级限额都可能是 429，单看报错分不清。
 * 能确认的只有：本实例另有一笔对同一个键的写入正在进行，或 1 秒内刚成功写过（都不算本次调用自己的重试）。
 * 只有这样的 429 才标 `sameKeyRateLimited`，供 cache-monitor 不计入持续故障；来源不明的 429 照常计数。
 */
function createSameKeyTracker(now: () => number) {
  const inFlight = new Map<string, Set<object>>()
  // 每个键最近一次成功写入的开始时间；失败的写入不占用这一秒，不算信号
  const lastSuccess = new Map<string, { owner: object; at: number }>()
  return {
    /** 包一次写入：报 429 且能确认同键时把 `confirmed` 置真。 */
    async track(
      key: string,
      owner: object,
      state: { confirmed: boolean },
      run: () => Promise<void>,
    ) {
      const at = now()
      const last = lastSuccess.get(key)
      const running = inFlight.get(key) ?? new Set<object>()
      const sibling =
        [...running].some((other) => other !== owner) ||
        (last !== undefined && last.owner !== owner && at - last.at < SAME_KEY_WRITE_WINDOW_MS)
      running.add(owner)
      inFlight.set(key, running)
      try {
        await run()
        if (lastSuccess.size >= TRACKED_KEYS_LIMIT && !lastSuccess.has(key))
          for (const [k, v] of lastSuccess)
            if (at - v.at >= SAME_KEY_WRITE_WINDOW_MS) lastSuccess.delete(k)
        lastSuccess.set(key, { owner, at })
      } catch (error) {
        if (sibling && classifyKvError(error).category === 'sameKeyRateLimit')
          state.confirmed = true
        throw error
      } finally {
        running.delete(owner)
        if (running.size === 0) inFlight.delete(key)
      }
    },
  }
}

function cacheUnavailable(sameKeyRateLimited: boolean, cause?: unknown) {
  return new AppError('CACHE_UNAVAILABLE', 'Cache is unavailable', {
    status: 503,
    // 供缓存失败计数识别：只有能确认的同键限流不算持续故障（见 cache-monitor）
    ...(sameKeyRateLimited ? { details: { sameKeyRateLimited: true } } : {}),
    ...(cause === undefined ? {} : { cause }),
  })
}

async function withKvRetry(
  operation: 'put' | 'delete',
  run: () => Promise<void>,
  state: { confirmed: boolean },
  options: Pick<RetryTransientOptions, 'sleep' | 'random'>,
) {
  try {
    await retryTransient(run, {
      ...options,
      classify: classifyKvError,
      onRetry: (info) => log.warn('cache.kv.retry', { operation, ...info }),
    })
  } catch (error) {
    if (!isRetryGiveUpError(error)) throw error
    // 参数错误等不可重试的错误保持原样，便于调用方定位；只有重试耗尽映射为 503。
    if (error.reason === 'non_retryable') throw error.cause
    const fields = {
      operation,
      category: error.category,
      code: error.code,
      transientRetries: error.retries.transient,
      sameKeyRetries: error.retries.sameKeyRateLimit,
      ...(error.category === 'sameKeyRateLimit' ? { sameKeyConfirmed: state.confirmed } : {}),
    }
    log.warn(
      error.category === 'sameKeyRateLimit'
        ? 'cache.kv.same_key_rate_limited'
        : 'cache.kv.unavailable',
      fields,
    )
    throw cacheUnavailable(error.category === 'sameKeyRateLimit' && state.confirmed)
  }
}

/** `retry` 仅供测试注入等待、抖动与时钟；值均为字符串，可安全重放（put 的 `retry: false` 除外，见 KeyValueStore）。 */
export function createCloudflareKv(
  binding: KVNamespace,
  retry: KvAdapterOptions = {},
): KeyValueStore {
  const { now = Date.now, ...retryOptions } = retry
  const tracker = createSameKeyTracker(now)
  function get(key: string): Promise<string | null>
  function get<T>(key: string, type: 'json'): Promise<T | null>
  function get<T>(key: string, type?: 'json'): Promise<T | string | null> {
    return type === 'json' ? binding.get<T>(key, 'json') : binding.get(key)
  }
  return {
    get,
    put: async (key, value, options) => {
      const owner = {}
      const state = { confirmed: false }
      const put = () =>
        tracker.track(key, owner, state, () =>
          binding.put(
            key,
            value,
            options?.expirationTtl === undefined
              ? undefined
              : { expirationTtl: Math.max(60, options.expirationTtl) },
          ),
        )
      if (options?.retry !== false) return withKvRetry('put', put, state, retryOptions)
      // 调用方要求只写一次：不在它放弃等待之后再重放；失败原样抛出，
      // 只有能确认的同键限流换成带标记的 CACHE_UNAVAILABLE（与重试路径同一判定）
      try {
        await put()
      } catch (error) {
        if (!state.confirmed) throw error
        log.warn('cache.kv.same_key_rate_limited', {
          operation: 'put',
          code: '429',
          sameKeyRetries: 0,
          sameKeyConfirmed: true,
        })
        throw cacheUnavailable(true, error)
      }
    },
    delete: (key) => {
      const owner = {}
      const state = { confirmed: false }
      return withKvRetry(
        'delete',
        () => tracker.track(key, owner, state, () => binding.delete(key)),
        state,
        retryOptions,
      )
    },
  }
}

export function createCloudflareRateLimiter(bindings: {
  RL_AUTH?: RateLimit
  RL_AI?: RateLimit
  RL_API?: RateLimit
  RL_SHARE_CARD?: RateLimit
  RL_ADMIN_MCP?: RateLimit
}): RateLimiter {
  const policies = {
    auth: bindings.RL_AUTH,
    ai: bindings.RL_AI,
    api: bindings.RL_API,
    shareCard: bindings.RL_SHARE_CARD,
    'admin-mcp': bindings.RL_ADMIN_MCP,
  }
  return {
    limit(policy, key) {
      const binding = policies[policy]
      if (!binding)
        throw new AppError('CAPABILITY_UNAVAILABLE', `${policy} rate limit is unavailable`, {
          status: 503,
        })
      return binding.limit({ key })
    },
  }
}

export function createCloudflareBackgroundTasks(
  ctx: Pick<ExecutionContext, 'waitUntil'>,
): BackgroundTasks {
  return { waitUntil: (promise) => ctx.waitUntil(promise) }
}

/** 仅可信 CF composition entry 调用；Node 不得把 cf-connecting-ip 作为客户端 IP。 */
export function createCloudflareRequestMetadata(request: Request): RequestMetadata {
  const cfRay = request.headers.get('cf-ray')
  return {
    requestId: newRequestId(),
    clientIp: request.headers.get('cf-connecting-ip'),
    ...(cfRay === null ? {} : { cfRay }),
  }
}

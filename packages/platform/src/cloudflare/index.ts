import { createDb, type DatabasePoolOptions, type HyperdriveBinding } from '@saas/db'
import {
  AppError,
  isRetryGiveUpError,
  isWorkersTransientMessage,
  type RetryClassification,
  type RetryTransientOptions,
  retryTransient,
} from '@saas/shared'
import { log } from '@saas/shared/log'
import {
  type BackgroundTasks,
  type ConfigScalar,
  type DatabaseAccess,
  defaultRateLimitPolicies,
  type KeyValueStore,
  type PlatformEnv,
  type RateLimiter,
  type RateLimitPolicies,
} from '../index.ts'
import type { RateLimitCounter } from './rate-limit-counter.ts'

export * from './queue.ts'
export * from './request-metadata.ts'
export * from './scheduler.ts'
export * from './workflow.ts'

/** app 先用自己的 schema 校验，再显式挑选标量；不把原始 env/bindings 交给业务。 */
export function createCloudflareEnv<C extends { [K in keyof C]: ConfigScalar }>(
  config: C,
  capabilities: PlatformEnv['capabilities'],
): PlatformEnv<C> {
  return { config, capabilities }
}

/**
 * 必须在每个请求/事件内创建；闭包只复用该次调用的客户端，不调用 sql.end。
 * Durable Object 例外：事件结束时运行时不回收连接，每个实例只创建一次并传 `idle_timeout`
 * （https://developers.cloudflare.com/hyperdrive/concepts/connection-lifecycle/ ，2026-12-25 核对）。
 */
export function createCloudflareDatabase(
  bindings: {
    HYPERDRIVE: HyperdriveBinding
    HYPERDRIVE_CACHED: HyperdriveBinding
  },
  options?: DatabasePoolOptions,
): DatabaseAccess {
  let business: ReturnType<typeof createDb> | undefined
  let publicData: ReturnType<typeof createDb> | undefined
  return {
    business: () => (business ??= createDb(bindings.HYPERDRIVE, options)),
    public: () => (publicData ??= createDb(bindings.HYPERDRIVE_CACHED, options)),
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

async function withKvRetry(
  operation: 'put' | 'delete',
  run: () => Promise<void>,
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
    }
    log.warn(
      error.category === 'sameKeyRateLimit'
        ? 'cache.kv.same_key_rate_limited'
        : 'cache.kv.unavailable',
      fields,
    )
    throw new AppError('CACHE_UNAVAILABLE', 'Cache is unavailable', { status: 503 })
  }
}

/** `retry` 仅供测试注入等待与抖动；值均为字符串，可安全重放（put 的 `retry: false` 除外，见 KeyValueStore）。 */
export function createCloudflareKv(
  binding: KVNamespace,
  retry: Pick<RetryTransientOptions, 'sleep' | 'random'> = {},
): KeyValueStore {
  function get(key: string): Promise<string | null>
  function get<T>(key: string, type: 'json'): Promise<T | null>
  function get<T>(key: string, type?: 'json'): Promise<T | string | null> {
    return type === 'json' ? binding.get<T>(key, 'json') : binding.get(key)
  }
  return {
    get,
    put: (key, value, options) => {
      const put = () =>
        binding.put(
          key,
          value,
          options?.expirationTtl === undefined
            ? undefined
            : { expirationTtl: Math.max(60, options.expirationTtl) },
        )
      // 调用方要求只写一次：失败原样抛出，不在它放弃等待之后再重放
      return options?.retry === false ? put() : withKvRetry('put', put, retry)
    },
    delete: (key) => withKvRetry('delete', () => binding.delete(key), retry),
  }
}

/**
 * 一次限流判断最多等多久，超时按不可用返回 503，不放行。平时几十毫秒内返回（design §14 的实测）；
 * 运行时会自己重试没有送达或连接中断的调用，默认 10 秒后不再发起新的重试，但首次尝试不会被这条规则取消
 * （https://developers.cloudflare.com/durable-objects/best-practices/automatic-retries/ ，2026-12-28 核对）。
 * 登录等不了那么久，也因此不再叠加自己的重试。
 */
export const RATE_LIMIT_TIMEOUT_MS = 3_000

/**
 * 限流：每个「策略 + 键」对应计数 Worker 里的一个 Durable Object（rate-limit-counter.ts），全局精确计数。
 * 不用原生 Rate Limiting 绑定：它按运行实例各自计数，主 Worker 放到数据库旁边后请求分散到多个实例，超额也拦不住
 * （https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/#accuracy ，2026-12-28 核对并实测）。
 */
export function createCloudflareRateLimiter(
  counters: DurableObjectNamespace<RateLimitCounter> | undefined,
  options: { policies?: Partial<RateLimitPolicies>; timeoutMs?: number } = {},
): RateLimiter {
  const policies = { ...defaultRateLimitPolicies, ...options.policies }
  return {
    async limit(policy, key) {
      if (!counters)
        throw new AppError('CAPABILITY_UNAVAILABLE', `${policy} rate limit is unavailable`, {
          status: 503,
        })
      const { limit, periodSeconds } = policies[policy]
      let timer: ReturnType<typeof setTimeout> | null = null
      try {
        // 键里有 IP：直接按名字取会让平台把名字随定时器保存，换成编号后平台只看得到摘要
        // （https://developers.cloudflare.com/durable-objects/api/id/#name ，2026-12-28 核对）
        const id = counters.idFromString(counters.idFromName(`${policy}:${key}`).toString())
        const success = await Promise.race([
          counters.get(id).hit(limit, periodSeconds * 1_000),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error('timeout')),
              options.timeoutMs ?? RATE_LIMIT_TIMEOUT_MS,
            )
          }),
        ])
        return { success }
      } catch (error) {
        // 不记键与异常正文
        const { overloaded = false, message } = error as { overloaded?: boolean; message?: string }
        log.warn('rate_limit.unavailable', { policy, overloaded, timeout: message === 'timeout' })
        throw new AppError('CACHE_UNAVAILABLE', 'Cache is unavailable', { status: 503 })
      } finally {
        clearTimeout(timer)
      }
    },
  }
}

export function createCloudflareBackgroundTasks(
  ctx: Pick<ExecutionContext, 'waitUntil'>,
): BackgroundTasks {
  return { waitUntil: (promise) => ctx.waitUntil(promise) }
}

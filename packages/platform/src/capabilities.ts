import type { Database } from '@saas/db'
import { AppError } from '@saas/shared'

/** 未装配的能力不能以空实现冒充成功；调用方在副作用发生前检查。 */
export type Capability<T> =
  | { readonly available: true; readonly value: T }
  | { readonly available: false }

export function requireCapability<T>(capability: Capability<T>, name: string): T {
  if (!capability.available)
    throw new AppError('CAPABILITY_UNAVAILABLE', `${name} is unavailable`, { status: 503 })
  return capability.value
}

export type ConfigScalar = string | number | boolean | undefined
export interface PlatformEnv<
  C extends { [K in keyof C]: ConfigScalar } = Readonly<Record<string, ConfigScalar>>,
> {
  /** composition root 传入已校验的标量配置；bindings 不进入业务 env。 */
  readonly config: Readonly<C>
  readonly capabilities: Readonly<{
    queue: boolean
    transactionalEnqueue: boolean
    workflow: boolean
    scheduler: boolean
    workersAi: boolean
    files: boolean
  }>
}

export interface DatabaseAccess {
  business(): Database
  /** 仅允许公开、可短暂陈旧的数据使用；不承诺 Node 有查询缓存。 */
  public(): Database
}

export interface KeyValueStore {
  get(key: string): Promise<string | null>
  get<T>(key: string, type: 'json'): Promise<T | null>
  /**
   * `retry: false`：只尝试一次，失败直接抛出，不按适配器的限流/临时错误策略重放。
   * 用于调用方自己设了截止、过后不能再写入的值（如按读取时间比较新旧的共享目录）：
   * 适配器在调用方放弃等待之后重放旧值，会覆盖别人刚写入的较新值。
   */
  put(
    key: string,
    value: string,
    options?: { expirationTtl?: number; retry?: boolean },
  ): Promise<void>
  delete(key: string): Promise<void>
}

export type RateLimitPolicy = 'auth' | 'ai' | 'api' | 'shareCard' | 'admin-mcp'
export type RateLimitPolicies = Readonly<
  Record<RateLimitPolicy, { readonly limit: number; readonly periodSeconds: number }>
>

/** 每个键在一个窗口内的次数，两种目标共用；入口可传入经校验的配置覆盖，未传的策略取这里的值。 */
export const defaultRateLimitPolicies: RateLimitPolicies = {
  auth: { limit: 10, periodSeconds: 60 },
  ai: { limit: 20, periodSeconds: 60 },
  api: { limit: 60, periodSeconds: 60 },
  shareCard: { limit: 30, periodSeconds: 60 },
  'admin-mcp': { limit: 120, periodSeconds: 60 },
}

export interface RateLimiter {
  limit(policy: RateLimitPolicy, key: string): Promise<{ success: boolean }>
}

export interface BackgroundTasks {
  waitUntil(promise: Promise<unknown>): void
}

export interface RequestMetadata {
  readonly clientIp: string | null
  readonly requestId: string
  readonly cfRay?: string
}

export type DependencyStatus = 'up' | 'down' | 'unavailable'
export interface QueueHealth {
  readonly status: DependencyStatus
}
export interface SchedulerHealth {
  readonly status: DependencyStatus
  /** 最近成功心跳的 UTC ISO 时间，未装配或没有记录时为 null。 */
  readonly lastCronAt: string | null
}
export interface TaskHealth {
  queue(): Promise<QueueHealth>
  scheduler(): Promise<SchedulerHealth>
}

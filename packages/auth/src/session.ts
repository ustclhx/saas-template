import type { KeyValueStore } from '@saas/platform'
import type { BetterAuthOptions, SecondaryStorage } from 'better-auth'

/**
 * 会话三层读取（design.md 决策 3，docs/04-auth-and-tenancy.md §1「Workers 适配要点」）：
 * 1. `session.cookieCache`：签名 Cookie 中缓存会话，maxAge 内不读 KV 也不查库；
 * 2. `secondaryStorage`（KV `CACHE`）：Cookie 缓存过期后先读 KV；KV 命中的会话副本再按数据库确认会话还在；
 * 3. 数据库 `session` 表（`storeSessionInDatabase`）：吊销与审计的事实来源，KV 未命中时回退查库。
 *
 * 吊销需经 Better Auth（退出登录、撤销会话、封禁、改密码等），它同时删除 KV 副本与数据库行；
 * 数据库会话删除后，旧会话最迟在 cookieCache maxAge 后失效（KV 副本按数据库确认，清 KV 失败也不放行）。
 * 敏感操作用 `requireFreshSession` 直接查库。
 */

/** Cookie 缓存时长（秒）：5 分钟 */
export const SESSION_COOKIE_CACHE_MAX_AGE = 5 * 60

const SECONDS_PER_DAY = 24 * 60 * 60

const KEY_PREFIX = 'auth:'

/**
 * 会话副本以数据库为准的两个钩子（由 createAuth 用数据库实现）：
 * - `exists`：KV 命中会话副本时确认数据库里这条会话还在；
 * - `recordFailedDelete`：清 KV 失败时记一条删除清单，由 jobs 的定时任务重试（与删号一致）。
 */
export interface SessionCacheGuard {
  exists(token: string): Promise<boolean>
  recordFailedDelete(key: string): Promise<void>
}

/** KV 值是否是以 `key` 为 token 的会话副本 `{ session, user }`（列表键、验证键等其他值都不是） */
function isSessionCopy(key: string, value: string): boolean {
  try {
    const parsed = JSON.parse(value) as { session?: { token?: unknown } } | null
    return parsed?.session?.token === key
  } catch {
    return false
  }
}

/**
 * 把 KV 适配为 Better Auth 的 `secondaryStorage`；键统一加 `auth:` 前缀，与 CACHE 中的其他用途区分。
 * KV 没有原子操作：`getAndDelete` 只在验证值不写库时用于一次性消费（这里写库，由数据库原子消费），
 * `increment` 只在内置限流存 secondaryStorage 时使用（这里改为内存），二者都不会被调用。
 *
 * 传入 guard 时，KV 命中的会话副本要在数据库里仍有这条会话才交给 Better Auth。Better Auth 读会话时
 * KV 命中就直接采信，续期时也只看 KV 副本：删号、封号、后台踢下线删了数据库会话而清 KV 失败时，
 * 留下的副本会被放行，并在每个续期点被续长到新的有效期。数据库里没有时删掉副本、按未命中处理。
 * 只在 KV 命中会话副本时查库：没带会话的请求不会读到会话键，不增加查库。
 */
export function kvSecondaryStorage(kv: KeyValueStore, guard?: SessionCacheGuard): SecondaryStorage {
  return {
    get: async (key) => {
      const value = await kv.get(KEY_PREFIX + key)
      if (value === null || !guard || !isSessionCopy(key, value)) return value
      if (await guard.exists(key)) return value
      try {
        await kv.delete(KEY_PREFIX + key)
      } catch {
        // 删不掉也不放行；之后每次读到都会再查库拒绝，副本随 TTL 过期
      }
      return null
    },
    getAndDelete: async (key) => {
      const value = await kv.get(KEY_PREFIX + key)
      if (value !== null) await kv.delete(KEY_PREFIX + key)
      return value
    },
    increment: () => {
      throw new Error('KV secondaryStorage does not support atomic increment')
    },
    set: async (key, value, ttl) => {
      await kv.put(
        KEY_PREFIX + key,
        value,
        ttl === undefined ? {} : { expirationTtl: Math.max(Math.ceil(ttl), 1) },
      )
    },
    delete: async (key) => {
      try {
        await kv.delete(KEY_PREFIX + key)
      } catch (error) {
        // Better Auth 在封号、踢下线等事务提交后清 KV，失败只记日志、不重试；这里记清单交给定时任务重试
        await guard?.recordFailedDelete(key)
        throw error
      }
    },
  }
}

/** `createAuth` 中与会话存储相关的选项；没有 KV 绑定时只用 Cookie 缓存 + 数据库。 */
export function sessionStorageOptions(
  kv: KeyValueStore | undefined,
  sessionDays: number,
  guard?: SessionCacheGuard,
) {
  return {
    session: {
      // 滚动续期：会话剩余不足 expiresIn - updateAge 时，下一次访问把有效期延长回 sessionDays
      expiresIn: sessionDays * SECONDS_PER_DAY,
      updateAge: SECONDS_PER_DAY,
      cookieCache: { enabled: true, maxAge: SESSION_COOKIE_CACHE_MAX_AGE },
      storeSessionInDatabase: true,
    },
    ...(kv && { secondaryStorage: kvSecondaryStorage(kv, guard) }),
    // 有 secondaryStorage 时 Better Auth 默认只把验证码 / 验证链接写入 KV；KV 跨节点最终一致，
    // 在另一个节点校验时可能读不到，因此同时写库，KV 未命中时回退查库
    verification: { storeInDatabase: true },
    // Better Auth 自带限流在有 secondaryStorage 时默认存 KV：每个请求都写同一个键，
    // 会触发 KV「同一键每秒最多写 1 次」的限制，且计数最终一致。认证入口的限流由 RL_AUTH 负责
    // （protection.ts），这里改用 isolate 内存，只作为同一 isolate 内的额外削峰
    rateLimit: { storage: 'memory' },
  } satisfies Partial<BetterAuthOptions>
}

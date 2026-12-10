import { env } from 'cloudflare:workers'
import { createDb } from '@saas/db'
import type { KeyValueStore, RateLimiter } from '@saas/platform'

/** CF 目标夹具；Node 项目精确替换此模块，业务断言不导入平台 binding。 */
const bindings = {
  app: env.HYPERDRIVE,
  migrator: env.HYPERDRIVE_MIGRATOR,
  /** 拒绝连接的库（global-setup 提供的空闲端口），用来测查库失败 */
  refused: env.HYPERDRIVE_REFUSED,
}
export function createAdminTestDb(role: keyof typeof bindings = 'app') {
  return createDb(bindings[role])
}

export const cacheValues = new Map<string, string>()
function get(key: string): Promise<string | null>
function get<T>(key: string, type: 'json'): Promise<T | null>
async function get<T>(key: string, type?: 'json'): Promise<T | string | null> {
  const value = cacheValues.get(key) ?? null
  return value === null || type !== 'json' ? value : (JSON.parse(value) as T)
}
export const adminCache: KeyValueStore = {
  get,
  async put(key, value) {
    cacheValues.set(key, value)
  },
  async delete(key) {
    cacheValues.delete(key)
  },
}
export const rateLimiter: RateLimiter = {
  limit: (_policy, key) => env.RL_AUTH.limit({ key }),
}

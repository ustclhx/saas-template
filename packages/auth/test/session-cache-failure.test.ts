import { env } from 'cloudflare:workers'
import { createDb } from '@saas/db'
import type { KeyValueStore } from '@saas/platform'
import { createCloudflareKv } from '@saas/platform/cloudflare'
import { and, sql } from 'drizzle-orm'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { requireFreshSession } from '../src/fresh-session.ts'
import { kvSecondaryStorage } from '../src/session.ts'
import {
  cookieHeader,
  PASSWORD,
  setup,
  signUpBody,
  testUsers,
  withoutCookieCache,
} from './helpers.ts'

// 缓存故障时撤销会话（技术主管事项 151；读缓存失败与删库失败见 sign-out-guard.ts）：Better Auth 撤销单条会话（退出登录、撤销单条会话）先清 KV
// 再删数据库行，清 KV 抛错时数据库会话仍有效，退出登录却返回成功。会话副本与设备列表两类键写删失败改为
// 只记日志、按成功返回，数据库照常删除；留下的副本依赖「KV 会话副本按数据库确认」（session-cache-guard.test.ts）拒绝。

const users = testUsers('cache-failure')
beforeAll(() => users.start())
afterEach(() => vi.restoreAllMocks())
afterAll(() => users.cleanup())

const config = { auth: { turnstile: false } }
const limiter = { limit: async () => ({ success: true }) }
const app = (cache?: KeyValueStore) =>
  setup({ ...(cache ? { cache } : {}), rateLimiter: limiter, config })
/** KV 读写删按键名失败的 CACHE；默认所有删除失败 */
function broken({
  del = () => true,
  put = () => false,
  get = () => false,
}: {
  del?: (key: string) => boolean
  put?: (key: string) => boolean
  get?: (key: string) => boolean
} = {}): KeyValueStore {
  const real = createCloudflareKv(env.CACHE)
  return {
    ...real,
    get: (async (key: string, type?: 'json') => {
      if (get(key)) throw new Error('kv down')
      return type ? real.get(key, type) : real.get(key)
    }) as KeyValueStore['get'],
    put: async (key, value, options) => {
      if (put(key)) throw new Error('kv down')
      await real.put(key, value, options)
    },
    delete: async (key) => {
      if (del(key)) throw new Error('kv down')
      await real.delete(key)
    },
  }
}
const logged = () => vi.spyOn(console, 'error').mockImplementation(() => {})

async function signUp(label: string) {
  const a = app()
  const email = users.email(label)
  const response = await a.post('/sign-up/email', signUpBody(email))
  expect(response.status).toBe(200)
  const body = (await response.json()) as { token: string; user: { id: string } }
  return { email, userId: body.user.id, token: body.token, cookie: cookieHeader(response) }
}
async function signIn(email: string) {
  const response = await app().post('/sign-in/email', { email, password: PASSWORD })
  expect(response.status).toBe(200)
  const body = (await response.json()) as { token: string }
  return { token: body.token, cookie: cookieHeader(response) }
}
const dbRows = async (token: string) =>
  (await app().db.$client`select id from session where token=${token}`).length
/**
 * 数据库会话已删后：用退出前的完整 Cookie（会话令牌 + 签名会话缓存）访问应用页面（数据库守卫）与改资料接口，
 * 都立即被拒；不带签名缓存时登录库的 get-session（经 KV 副本）也返回空。
 * 带着签名缓存的 get-session 在缓存有效期内仍可能返回旧用户，是 Better Auth Cookie 缓存的边界
 * （dist/api/routes/session.mjs 在查库前按签名缓存返回），见 docs/04-auth-and-tenancy.md「吊销不是即时的」。
 */
async function expectRevoked(token: string, cookie: string) {
  expect(cookie).toMatch(/session_data=/)
  expect(await dbRows(token)).toBe(0)
  const a = app()
  await expect(
    requireFreshSession({ auth: a.auth, db: a.db, headers: new Headers({ cookie }) }),
  ).rejects.toMatchObject({ code: 'SESSION_REQUIRED' })
  const write = await a.post('/update-user', { name: 'Stale cookie write' }, { cookie })
  expect(write.status).toBe(401)
  const response = await a.get('/get-session', { cookie: withoutCookieCache(cookie) })
  expect(response.status).toBe(200)
  expect(await response.text()).toBe('null')
}
const sessionTokenOnly = (key: string) => /^auth:[A-Za-z0-9]{32}$/.test(key)
const deviceListOnly = (key: string) => key.startsWith('auth:active-sessions-')

describe('缓存故障时撤销会话：数据库会话照常删除', () => {
  it('退出登录（会话副本与设备列表都删不掉）：返回成功，数据库会话已删，旧令牌被拒', async () => {
    const errors = logged()
    const user = await signUp('signout-all')
    const response = await app(broken()).post('/sign-out', {}, { cookie: user.cookie })
    expect(response.status).toBe(200)
    expect(response.headers.getSetCookie().some((c) => /session_token=;/.test(c))).toBe(true)
    // 依赖 A：数据库会话已删、缓存副本还在时，旧令牌也被拒
    expect(await env.CACHE.get(`auth:${user.token}`)).not.toBeNull()
    await expectRevoked(user.token, user.cookie)
    expect(errors.mock.calls.flat().join(' ')).toContain('auth.session_cache_write_failed')
  })

  it('退出登录（读会话副本失败）：Better Auth 删会话前先读缓存，读失败时跳过删库；兜底照样删掉数据库会话', async () => {
    logged()
    const user = await signUp('signout-read')
    const response = await app(broken({ del: () => false, get: sessionTokenOnly })).post(
      '/sign-out',
      {},
      { cookie: user.cookie },
    )
    expect(response.status).toBe(200)
    expect(response.headers.getSetCookie().some((c) => /session_token=;/.test(c))).toBe(true)
    await expectRevoked(user.token, user.cookie)
  })

  it('退出登录（读设备列表失败）：数据库会话已删', async () => {
    logged()
    const user = await signUp('signout-read-list')
    const response = await app(broken({ del: () => false, get: deviceListOnly })).post(
      '/sign-out',
      {},
      { cookie: user.cookie },
    )
    expect(response.status).toBe(200)
    await expectRevoked(user.token, user.cookie)
  })

  it('退出登录（数据库删除失败）：返回失败且不清 Cookie，会话仍有效，恢复后再退出成功', async () => {
    logged()
    const user = await signUp('signout-db-down')
    const real = createDb(env.HYPERDRIVE)
    let deletes = 0
    const failingDelete = new Proxy(real, {
      get: (target, key, receiver) =>
        key === 'delete'
          ? () => {
              deletes++
              throw new Error('db down')
            }
          : Reflect.get(target, key, receiver),
    })
    const failed = await setup({ rateLimiter: limiter, config, db: failingDelete }).post(
      '/sign-out',
      {},
      { cookie: user.cookie },
    )
    expect(failed.status).toBe(500)
    expect(((await failed.json()) as { code?: string }).code).toBe('SIGN_OUT_FAILED')
    expect(failed.headers.getSetCookie()).toEqual([])
    // 退出只做一次权威删除，失败即返回，不进入 Better Auth 自带的处理
    expect(deletes).toBe(1)
    expect(await dbRows(user.token)).toBe(1)
    const retried = await app().post('/sign-out', {}, { cookie: user.cookie })
    expect(retried.status).toBe(200)
    await expectRevoked(user.token, user.cookie)
  })

  it('退出登录（真实查询失败）：日志只有固定错误类型与数据库错误码，不含会话令牌与 SQL', async () => {
    const lines: string[] = []
    for (const method of ['error', 'warn', 'log', 'info'] as const)
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        lines.push(
          args
            .map((arg) => (arg instanceof Error ? `${arg.message}\n${arg.stack}` : String(arg)))
            .join(' '),
        )
      })
    const user = await signUp('signout-db-query')
    const real = createDb(env.HYPERDRIVE)
    // 让删除语句在 Postgres 里真实失败（除零，SQLSTATE 22012），Drizzle 异常的 message 带 SQL 与令牌参数
    const failingQuery = new Proxy(real, {
      get: (target, key, receiver) =>
        key === 'delete'
          ? (table: Parameters<typeof real.delete>[0]) => {
              const query = target.delete(table)
              return {
                where: (condition: Parameters<typeof query.where>[0]) =>
                  query.where(and(condition, sql`1 / 0 = 1`)),
              }
            }
          : Reflect.get(target, key, receiver),
    }) as typeof real
    const failed = await setup({ rateLimiter: limiter, config, db: failingQuery }).post(
      '/sign-out',
      {},
      { cookie: user.cookie },
    )
    expect(failed.status).toBe(500)
    const output = lines.join('\n')
    expect(output).toContain('auth.sign_out_session_delete_failed')
    expect(output).toContain('22012')
    expect(output).not.toContain(user.token)
    expect(output).not.toMatch(/delete from/i)
    expect(await dbRows(user.token)).toBe(1)
  })

  it('退出登录（只有设备列表删不掉）：数据库会话已删', async () => {
    logged()
    const user = await signUp('signout-list')
    const response = await app(broken({ del: deviceListOnly })).post(
      '/sign-out',
      {},
      { cookie: user.cookie },
    )
    expect(response.status).toBe(200)
    await expectRevoked(user.token, user.cookie)
  })

  it('退出登录（还有其他会话，设备列表写不进去）：数据库会话已删，其他会话不受影响', async () => {
    logged()
    const user = await signUp('signout-list-set')
    const other = await signIn(user.email)
    const response = await app(broken({ del: () => false, put: deviceListOnly })).post(
      '/sign-out',
      {},
      { cookie: user.cookie },
    )
    expect(response.status).toBe(200)
    await expectRevoked(user.token, user.cookie)
    expect(await dbRows(other.token)).toBe(1)
  })

  it('撤销单条会话（会话副本删不掉）：返回成功，被撤销的数据库会话已删、旧令牌被拒', async () => {
    logged()
    const user = await signUp('revoke-one')
    const one = await signIn(user.email)
    const single = await app(broken({ del: sessionTokenOnly })).post(
      '/revoke-session',
      { token: one.token },
      { cookie: user.cookie },
    )
    expect(single.status).toBe(200)
    await expectRevoked(one.token, one.cookie)
    expect(await dbRows(user.token)).toBe(1)
  })

  it('撤销全部会话（缓存删除全部失败）：返回成功，数据库会话全部删除、旧令牌被拒', async () => {
    logged()
    const user = await signUp('revoke-all')
    const other = await signIn(user.email)
    const all = await app(broken()).post('/revoke-sessions', {}, { cookie: user.cookie })
    expect(all.status).toBe(200)
    for (const session of [user, other]) await expectRevoked(session.token, session.cookie)
  })

  it('改密码并退出其他设备（缓存删除全部失败）：新密码生效，其他数据库会话已删、旧令牌被拒', async () => {
    logged()
    const user = await signUp('change-password')
    const other = await signIn(user.email)
    const changed = await app(broken()).post(
      '/change-password',
      {
        currentPassword: PASSWORD,
        newPassword: 'another-long-password-9',
        revokeOtherSessions: true,
      },
      { cookie: user.cookie },
    )
    expect(changed.status).toBe(200)
    await expectRevoked(other.token, other.cookie)
    expect(
      (
        await app().post('/sign-in/email', {
          email: user.email,
          password: 'another-long-password-9',
        })
      ).status,
    ).toBe(200)
  })

  it('找回密码（缓存全部删不掉）：仍如实失败，密码与会话都不变（验证值键不在放宽范围）', async () => {
    logged()
    const user = await signUp('reset')
    const before = await signIn(user.email)
    const a = app(broken())
    await a.post('/request-password-reset', { email: user.email, redirectTo: '/reset-password' })
    const mail = a.sent.find((m) => m.type === 'reset-password')
    const token = new URL(mail?.type === 'reset-password' ? mail.url : 'http://x/').pathname
      .split('/')
      .pop()
    const reset = await a.post('/reset-password', { token, newPassword: 'another-long-password-9' })
    expect(reset.status).toBe(500)
    expect(
      (await app().post('/sign-in/email', { email: user.email, password: PASSWORD })).status,
    ).toBe(200)
    expect(
      (
        await app().post('/sign-in/email', {
          email: user.email,
          password: 'another-long-password-9',
        })
      ).status,
    ).toBe(401)
    expect(await dbRows(before.token)).toBe(1)
  })
})

describe('按缓存设备列表枚举会话的接口保持关闭', () => {
  it('「退出其他设备」与「设备列表」返回 404', async () => {
    const user = await signUp('disabled-paths')
    for (const [method, path] of [
      ['POST', '/revoke-other-sessions'],
      ['GET', '/list-sessions'],
    ] as const) {
      const response = await app().request(method, path, method === 'POST' ? {} : undefined, {
        cookie: user.cookie,
      })
      expect(
        response.status,
        `${path}：这两个接口按缓存清单撤销会漏会话，要开先改成以数据库为准`,
      ).toBe(404)
    }
  })
})

describe('只放宽会话副本与设备列表两类键', () => {
  it('其他键删除或写入失败仍抛错；没有数据库确认时也不放宽', async () => {
    logged()
    const failing = broken({ del: () => true, put: () => true })
    const guarded = kvSecondaryStorage(failing, { exists: async () => true })
    await expect(guarded.delete('verification:reset-password:x')).rejects.toThrow('kv down')
    await expect(guarded.delete('api-key:abc')).rejects.toThrow('kv down')
    await expect(guarded.set('verification:x', 'v', 60)).rejects.toThrow('kv down')
    // 会话副本自身的写入（登录时）不放宽
    await expect(guarded.set('a'.repeat(32), '{}', 60)).rejects.toThrow('kv down')
    // 放宽的两类
    await expect(guarded.delete('a'.repeat(32))).resolves.toBeUndefined()
    await expect(guarded.delete('active-sessions-u1')).resolves.toBeUndefined()
    await expect(guarded.set('active-sessions-u1', '[]', 60)).resolves.toBeUndefined()
    // 没有 guard（不按数据库确认副本）时不放宽，避免留下会被采信的副本
    const unguarded = kvSecondaryStorage(failing)
    await expect(unguarded.delete('a'.repeat(32))).rejects.toThrow('kv down')
  })
})

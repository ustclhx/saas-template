import { env } from 'cloudflare:workers'
import type { KeyValueStore } from '@saas/platform'
import { createCloudflareKv } from '@saas/platform/cloudflare'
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

// 缓存故障时撤销会话（技术主管事项 151）：Better Auth 撤销单条会话（退出登录、撤销单条 / 其他会话）先清 KV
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
/** KV 写删按键名失败的 CACHE；默认所有删除失败 */
function broken({
  del = () => true,
  put = () => false,
}: {
  del?: (key: string) => boolean
  put?: (key: string) => boolean
} = {}): KeyValueStore {
  const real = createCloudflareKv(env.CACHE)
  return {
    ...real,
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
/** 数据库会话已删后，旧令牌在应用页面（数据库守卫）和登录库接口（经 KV 副本）都被拒绝 */
async function expectRevoked(token: string, cookie: string) {
  expect(await dbRows(token)).toBe(0)
  const a = app()
  await expect(
    requireFreshSession({ auth: a.auth, db: a.db, headers: new Headers({ cookie }) }),
  ).rejects.toMatchObject({ code: 'SESSION_REQUIRED' })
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

  it('撤销其他会话（缓存删除全部失败）：返回成功，其他数据库会话已删、旧令牌被拒，当前会话保留', async () => {
    logged()
    const user = await signUp('revoke-others')
    const others = [await signIn(user.email), await signIn(user.email)]
    const rest = await app(broken()).post('/revoke-other-sessions', {}, { cookie: user.cookie })
    expect(rest.status).toBe(200)
    for (const other of others) await expectRevoked(other.token, other.cookie)
    expect(await dbRows(user.token)).toBe(1)
  })

  it('设备列表写入失败时登录的会话：缓存恢复后撤销其他会话照样撤掉（设备列表按数据库生成）', async () => {
    logged()
    const user = await signUp('device-list')
    // 第二台设备登录时设备列表写不进去（会话副本照常写入）
    const missed = await app(broken({ del: () => false, put: deviceListOnly })).post(
      '/sign-in/email',
      { email: user.email, password: PASSWORD },
    )
    expect(missed.status).toBe(200)
    const second = {
      token: ((await missed.json()) as { token: string }).token,
      cookie: cookieHeader(missed),
    }
    // 缓存恢复，第三台设备正常登录、设备列表写入成功
    const third = await signIn(user.email)
    // 设备列表按数据库生成：漏登记的会话也在列表里
    const list = await app().get('/list-sessions', { cookie: withoutCookieCache(user.cookie) })
    const tokens = ((await list.json()) as { token: string }[]).map(({ token }) => token)
    expect(tokens).toEqual(expect.arrayContaining([user.token, second.token, third.token]))
    const rest = await app().post('/revoke-other-sessions', {}, { cookie: user.cookie })
    expect(rest.status).toBe(200)
    for (const revoked of [second, third]) await expectRevoked(revoked.token, revoked.cookie)
    const remaining = await app().db.$client`select token from session where user_id=${user.userId}`
    expect(remaining.map(({ token }) => token)).toEqual([user.token])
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

describe('只放宽会话副本与设备列表两类键', () => {
  it('其他键删除或写入失败仍抛错；没有数据库确认时也不放宽', async () => {
    logged()
    const failing = broken({ del: () => true, put: () => true })
    const guarded = kvSecondaryStorage(failing, {
      exists: async () => true,
      activeSessions: async () => [],
    })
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

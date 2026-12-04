import { env } from 'cloudflare:workers'
import { createDb } from '@saas/db'
import type { KeyValueStore } from '@saas/platform'
import { createCloudflareKv } from '@saas/platform/cloudflare'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { DELETION_CLEANUP_PREFIX, deleteAccount, retryDeletionCleanup } from '../src/deletion.ts'
import {
  cookieHeader,
  recordingDb,
  setup,
  signUpBody,
  silenceExpectedErrors,
  testUsers,
  withoutCookieCache,
} from './helpers.ts'

// 已删会话不能靠 KV 副本继续使用或续期（事项 134）：Better Auth 读会话时 KV 命中就采信、续期也只看
// KV 副本。删号、封号、后台踢下线删了数据库会话而清 KV 失败时，副本曾被放行并在每个续期点续长。

const users = testUsers('cache-guard')
const deleted: { id: string }[] = []
beforeAll(() => users.start())
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})
afterAll(async () => {
  const sql = setup().db.$client
  const migrator = createDb(env.HYPERDRIVE_MIGRATOR).$client
  for (const user of deleted) {
    await migrator`delete from audit_log where actor_user_id=${user.id} or workspace_id=${user.id}`
    await sql`update "user" set email=${users.email('cleanup')} where id=${user.id}`
  }
  await users.cleanup()
})

const DAY = 86_400_000
const app = () =>
  setup({
    rateLimiter: { limit: async () => ({ success: true }) },
    config: { auth: { turnstile: false } },
  })
/** 清 KV 一律失败的 CACHE（读写照常） */
const failingDeletes = (): KeyValueStore => ({
  ...createCloudflareKv(env.CACHE),
  delete: async () => {
    throw new Error('kv down')
  },
})

async function signedIn(a: ReturnType<typeof app>, label: string) {
  const email = users.email(label)
  const response = await a.post('/sign-up/email', signUpBody(email))
  expect(response.status).toBe(200)
  const body = (await response.json()) as { token: string; user: { id: string } }
  const cookie = cookieHeader(response)
  return {
    email,
    token: body.token,
    userId: body.user.id,
    cookie,
    tokenOnly: withoutCookieCache(cookie),
  }
}
const cached = async (token: string) => {
  const raw = await env.CACHE.get(`auth:${token}`)
  return raw
    ? (JSON.parse(raw) as { session: { expiresAt: string }; user: { banned?: boolean | null } })
    : null
}
async function sessionAt(a: ReturnType<typeof app>, cookie: string, at?: number) {
  if (at !== undefined) {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(at)
  }
  try {
    const response = await a.get('/get-session', { cookie })
    const text = await response.text()
    return response.status === 200 && text !== 'null'
  } finally {
    vi.useRealTimers()
  }
}
/** 数据库会话已删、KV 副本还在之后：现在取不到，到续期点也不会被续长 */
async function expectNoReuseOrRenewal(a: ReturnType<typeof app>, token: string, cookie: string) {
  const start = Date.now()
  expect(await sessionAt(a, cookie)).toBe(false)
  for (const day of [2, 2.5, 10]) expect(await sessionAt(a, cookie, start + day * DAY)).toBe(false)
  expect(await cached(token)).toBeNull()
}
const manifestsFor = (a: ReturnType<typeof app>, token: string) =>
  a.db.$client<{ id: string }[]>`select id from verification
    where identifier like ${`${DELETION_CLEANUP_PREFIX}%`} and value like ${`%${token}%`}`

describe('KV 会话副本以数据库为准', () => {
  it('删号：清缓存失败留下的副本取不到会话、不被续期', async () => {
    const a = app()
    const user = await signedIn(a, 'delete')
    deleted.push({ id: user.userId })
    silenceExpectedErrors(/kv down/, /credential-cache/)
    await expect(
      deleteAccount({
        auth: a.auth,
        db: a.db,
        headers: new Headers({ cookie: user.cookie }),
        kv: failingDeletes(),
        clientIp: a.ip,
      }),
    ).rejects.toMatchObject({ code: 'DELETION_CLEANUP_FAILED' })
    expect(await cached(user.token)).not.toBeNull()
    await expectNoReuseOrRenewal(a, user.token, user.tokenOnly)
  })

  it('封号：清缓存失败时记清单；重试前取不到会话，重试后副本被清掉', async () => {
    const a = app()
    const user = await signedIn(a, 'ban')
    const broken = setup({ cache: failingDeletes(), config: { auth: { turnstile: false } } })
    const ctx = await broken.auth.$context
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await ctx.internalAdapter.updateUser(user.userId, { banned: true, banReason: 'test' })
    await ctx.internalAdapter.deleteUserSessions(user.userId)
    // 重试前：副本还在、缓存里的用户已标成封禁，但取会话已被拒
    expect((await cached(user.token))?.user.banned).toBe(true)
    const manifests = await manifestsFor(a, user.token)
    expect(manifests).toHaveLength(1)
    expect(await sessionAt(a, user.tokenOnly)).toBe(false)
    // 取会话时按数据库判定并顺手删掉了副本；再放回副本，确认定时任务的重试也能清掉它
    await env.CACHE.put(`auth:${user.token}`, JSON.stringify({ session: { token: user.token } }))
    const kv = createCloudflareKv(env.CACHE)
    expect(
      await retryDeletionCleanup(a.db, kv, { manifestIds: manifests.map(({ id }) => id) }),
    ).toMatchObject({ completed: 1, failed: 0 })
    expect(await cached(user.token)).toBeNull()
    expect(await manifestsFor(a, user.token)).toHaveLength(0)
    await a.db.$client`update "user" set banned=false where id=${user.userId}`
  })

  it('后台踢下线：清缓存失败时记清单，副本取不到会话、不被续期', async () => {
    const a = app()
    const user = await signedIn(a, 'kick')
    const broken = setup({ cache: failingDeletes(), config: { auth: { turnstile: false } } })
    const ctx = await broken.auth.$context
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await ctx.internalAdapter.deleteUserSessions(user.userId)
    expect(await cached(user.token)).not.toBeNull()
    expect(await manifestsFor(a, user.token)).toHaveLength(1)
    // 只看 KV 的登录库接口同样拒绝
    for (const [method, path, body] of [
      ['GET', '/list-sessions', undefined],
      ['POST', '/update-user', { name: 'Renamed' }],
      ['GET', '/organization/list', undefined],
    ] as const) {
      await env.CACHE.put(`auth:${user.token}`, (await env.CACHE.get(`auth:${user.token}`)) ?? '')
      const response = await a.request(method, path, body, { cookie: user.tokenOnly })
      expect(response.status, path).toBe(401)
    }
    await expectNoReuseOrRenewal(a, user.token, user.tokenOnly)
    for (const { id } of await manifestsFor(a, user.token))
      await a.db.$client`delete from verification where id=${id}`
  })

  it('数据库会话还在时照常取到；没带会话的访客请求不查库', async () => {
    const { db, queries } = recordingDb()
    const a = setup({ db, config: { auth: { turnstile: false } } })
    const user = await signedIn(a, 'live')
    queries.length = 0
    expect(await sessionAt(a, user.tokenOnly)).toBe(true)
    expect(queries.filter((q) => q.query.includes('from session where token'))).toHaveLength(1)
    queries.length = 0
    const visitor = await a.get('/get-session')
    expect(await visitor.text()).toBe('null')
    expect(queries).toEqual([])
    await db.$client.end()
  })
})

import { env } from 'cloudflare:workers'
import { createDb } from '@saas/db'
import type { KeyValueStore } from '@saas/platform'
import { createCloudflareKv } from '@saas/platform/cloudflare'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { deleteAccount } from '../src/deletion.ts'
import {
  AUTH_ERROR_LOG,
  cookieHeader,
  PASSWORD,
  recordingDb,
  setup,
  signUpBody,
  silenceExpectedErrors,
  testUsers,
  withoutCookieCache,
} from './helpers.ts'

// 已删会话不能靠 KV 副本继续使用或续期（事项 134）：Better Auth 读会话时 KV 命中就采信、续期也只看
// KV 副本。删号、封号、撤销会话时删了数据库会话而清 KV 失败，副本曾被放行并在每个续期点续长。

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
const config = { auth: { turnstile: false } }
const kv = () => createCloudflareKv(env.CACHE)
/** 清 KV 失败的 CACHE（读写照常）：`failing` 决定第几次删除失败，默认全部失败 */
function failingDeletes(failing: (call: number) => boolean = () => true): KeyValueStore {
  const real = kv()
  let calls = 0
  return {
    ...real,
    delete: async (key) => {
      if (failing(++calls)) throw new Error('kv down')
      await real.delete(key)
    },
  }
}
const app = (cache: KeyValueStore = kv()) =>
  setup({ cache, rateLimiter: { limit: async () => ({ success: true }) }, config })

async function signUp(a: ReturnType<typeof app>, label: string) {
  const email = users.email(label)
  const response = await a.post('/sign-up/email', signUpBody(email))
  expect(response.status).toBe(200)
  const body = (await response.json()) as { token: string; user: { id: string } }
  return { email, userId: body.user.id, token: body.token, cookie: cookieHeader(response) }
}
async function signIn(a: ReturnType<typeof app>, email: string) {
  const response = await a.post('/sign-in/email', { email, password: PASSWORD })
  expect(response.status).toBe(200)
  const body = (await response.json()) as { token: string }
  return { token: body.token, cookie: cookieHeader(response) }
}
const copy = async (token: string) => {
  const raw = await env.CACHE.get(`auth:${token}`)
  return raw
    ? (JSON.parse(raw) as { session: { expiresAt: string }; user: { banned?: boolean | null } })
    : null
}
async function sessionAt(a: ReturnType<typeof app>, cookie: string, at: number) {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(at)
  try {
    const response = await a.get('/get-session', { cookie })
    expect(response.status).toBe(200)
    return (await response.json()) as unknown
  } finally {
    vi.useRealTimers()
  }
}
/**
 * 数据库会话已删、KV 副本还在：清 KV 继续失败（副本删不掉）时，当天与跨过续期点（第 2、2.5、10 天）
 * 都取不到会话，副本的到期时间没有被续长。续期点首次读取前先确认原副本真实存在。
 */
async function expectNeitherServedNorRenewed(token: string, cookie: string) {
  const original = await copy(token)
  expect(original).not.toBeNull()
  const stuck = app(failingDeletes())
  const start = Date.now()
  for (const day of [0, 2, 2.5, 10]) {
    expect(await sessionAt(stuck, withoutCookieCache(cookie), start + day * DAY)).toBeNull()
    expect((await copy(token))?.session.expiresAt).toBe(original?.session.expiresAt)
  }
}
describe('KV 会话副本以数据库为准', () => {
  it('删号：清缓存失败留下的副本取不到会话、跨续期点也不被续长', async () => {
    const a = app()
    const user = await signUp(a, 'delete')
    deleted.push({ id: user.userId })
    silenceExpectedErrors(/kv down/, /credential-cache/, AUTH_ERROR_LOG)
    await expect(
      deleteAccount({
        auth: a.auth,
        db: a.db,
        headers: new Headers({ cookie: user.cookie }),
        kv: failingDeletes(),
        clientIp: a.ip,
      }),
    ).rejects.toMatchObject({ code: 'DELETION_CLEANUP_FAILED' })
    await expectNeitherServedNorRenewed(user.token, user.cookie)
  })

  it('封号（两条会话、清缓存全部失败）：两条副本都取不到会话、跨续期点也不被续长', async () => {
    const a = app()
    const user = await signUp(a, 'ban')
    const second = await signIn(a, user.email)
    const ctx = await app(failingDeletes()).auth.$context
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await ctx.internalAdapter.updateUser(user.userId, { banned: true, banReason: 'test' })
    await ctx.internalAdapter.deleteUserSessions(user.userId)
    expect(await a.db.$client`select id from session where user_id=${user.userId}`).toHaveLength(0)
    await expectNeitherServedNorRenewed(user.token, user.cookie)
    await expectNeitherServedNorRenewed(second.token, second.cookie)
    await a.db.$client`update "user" set banned=false where id=${user.userId}`
  })

  // 撤销单条会话、退出登录：Better Auth 先清缓存再删数据库，清缓存失败时只记日志、照常删数据库
  // （session-cache-failure.test.ts），留下的副本同样由数据库确认拒绝。按用户撤销全部会话（撤销全部、封号、找回密码、改邮箱等）先删数据库，
  // 提交后清缓存，失败只记日志，才会留下副本，这里用用户自助的「撤销全部会话」验证。
  it('撤销全部会话（用户自助入口，清缓存全部失败）：副本取不到会话、不被续长，只看缓存的接口也拒绝', async () => {
    const a = app()
    const user = await signUp(a, 'revoke')
    const other = await signIn(a, user.email)
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const response = await app(failingDeletes()).post(
      '/revoke-sessions',
      {},
      { cookie: user.cookie },
    )
    expect(response.status).toBe(200)
    expect(await a.db.$client`select id from session where user_id=${user.userId}`).toHaveLength(0)
    for (const session of [user, other])
      await expectNeitherServedNorRenewed(session.token, session.cookie)
    for (const [method, path, body] of [
      ['POST', '/update-user', { name: 'Renamed' }],
      ['GET', '/organization/list', undefined],
    ] as const) {
      const result = await app(failingDeletes()).request(method, path, body, {
        cookie: withoutCookieCache(other.cookie),
      })
      expect(result.status, path).toBe(401)
    }
  })

  it('数据库会话还在时照常取到；没带会话的访客请求不查库', async () => {
    const { db, queries } = recordingDb()
    const a = setup({ db, config })
    const user = await signUp(a, 'live')
    queries.length = 0
    expect(await sessionAt(a, withoutCookieCache(user.cookie), Date.now())).not.toBeNull()
    expect(
      queries.filter((q) => q.query.includes('from "session" where "session"."token" = $1')),
    ).toHaveLength(1)
    queries.length = 0
    const visitor = await a.get('/get-session')
    expect(await visitor.text()).toBe('null')
    expect(queries).toEqual([])
    await db.$client.end()
  })
})

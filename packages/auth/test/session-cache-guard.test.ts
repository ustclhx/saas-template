import { env } from 'cloudflare:workers'
import { createDb } from '@saas/db'
import type { KeyValueStore } from '@saas/platform'
import { createCloudflareKv } from '@saas/platform/cloudflare'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  DELETION_CLEANUP_PREFIX,
  deleteAccount,
  recordCacheCleanup,
  retryDeletionCleanup,
} from '../src/deletion.ts'
import {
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
// 后台封号的实际入口（executeAdminAuthAction）另见 apps/web/test/admin-users.test.ts。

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
const manifests = (a: ReturnType<typeof app>, userTokens: readonly string[]) =>
  a.db.$client<{ id: string; value: string }[]>`select id,value from verification
    where identifier like ${`${DELETION_CLEANUP_PREFIX}%`}
    and exists (select 1 from jsonb_array_elements_text(value::jsonb) k where k in ${a.db.$client([...userTokens])})`
const manifestKeys = async (a: ReturnType<typeof app>, tokens: readonly string[]) =>
  (await manifests(a, tokens)).flatMap(({ value }) => JSON.parse(value) as string[]).sort()
async function dropManifests(a: ReturnType<typeof app>, tokens: readonly string[]) {
  for (const { id } of await manifests(a, tokens))
    await a.db.$client`delete from verification where id=${id}`
}

describe('KV 会话副本以数据库为准', () => {
  it('删号：清缓存失败留下的副本取不到会话、跨续期点也不被续长', async () => {
    const a = app()
    const user = await signUp(a, 'delete')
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
    await expectNeitherServedNorRenewed(user.token, user.cookie)
    // 删号自己的清单照旧记下（删号路径另有用例覆盖重试）
    expect(await manifestKeys(a, [user.token])).toContain(user.token)
    await dropManifests(a, [user.token])
  })

  it('封号（两条会话、清缓存全部失败）：整批会话记清单；重试前后都取不到会话，重试清掉原副本', async () => {
    const a = app()
    const user = await signUp(a, 'ban')
    const second = await signIn(a, user.email)
    const tokens = [user.token, second.token]
    const ctx = await app(failingDeletes()).auth.$context
    await ctx.internalAdapter.updateUser(user.userId, { banned: true, banReason: 'test' })
    await ctx.internalAdapter.deleteUserSessions(user.userId)
    // 清单只含这两条会话的副本键，不含会话列表键与验证值键
    expect(await manifestKeys(a, tokens)).toEqual([...tokens].sort())
    // 缓存里的用户已标成封禁（底层原语刷新了副本）
    expect((await copy(user.token))?.user.banned).toBe(true)
    await expectNeitherServedNorRenewed(user.token, user.cookie)
    await expectNeitherServedNorRenewed(second.token, second.cookie)
    // 重试是第一次真正删除：原副本此前一直都在
    for (const token of tokens) expect(await copy(token)).not.toBeNull()
    const ids = (await manifests(a, tokens)).map(({ id }) => id)
    expect(await retryDeletionCleanup(a.db, kv(), { manifestIds: ids })).toMatchObject({
      completed: ids.length,
      failed: 0,
    })
    for (const token of tokens) expect(await copy(token)).toBeNull()
    expect(await manifests(a, tokens)).toHaveLength(0)
    expect(await sessionAt(a, withoutCookieCache(user.cookie), Date.now())).toBeNull()
    await a.db.$client`update "user" set banned=false where id=${user.userId}`
  })

  it('撤销其他会话（用户自助入口，两条其他会话、第一条清缓存失败）：两条都处理，失败的记清单且不被放行', async () => {
    const a = app()
    const user = await signUp(a, 'revoke')
    const others = [await signIn(a, user.email), await signIn(a, user.email)]
    // 只让第一次删除失败：Better Auth 原本在第一条失败时结束整批
    const partial = app(failingDeletes((call) => call === 1))
    const response = await partial.post('/revoke-other-sessions', {}, { cookie: user.cookie })
    expect(response.status).toBe(200)
    const copies = await Promise.all(others.map(({ token }) => copy(token)))
    const failed = others[copies.findIndex((value) => value !== null)]
    expect(copies.filter((value) => value !== null)).toHaveLength(1)
    expect(failed).toBeDefined()
    if (!failed) return
    expect(
      await manifestKeys(
        a,
        others.map(({ token }) => token),
      ),
    ).toEqual([failed.token])
    await expectNeitherServedNorRenewed(failed.token, failed.cookie)
    // 只看 KV 的登录库接口同样拒绝
    for (const [method, path, body] of [
      ['GET', '/list-sessions', undefined],
      ['POST', '/update-user', { name: 'Renamed' }],
      ['GET', '/organization/list', undefined],
    ] as const) {
      const stuck = app(failingDeletes())
      const result = await stuck.request(method, path, body, {
        cookie: withoutCookieCache(failed.cookie),
      })
      expect(result.status, path).toBe(401)
    }
    // 当前会话不受影响
    expect(await sessionAt(a, withoutCookieCache(user.cookie), Date.now())).not.toBeNull()
    await dropManifests(a, [failed.token])
  })

  it('清单只记会话副本键，不记会话列表键与验证值键', async () => {
    const a = app()
    const token = `t${crypto.randomUUID().replaceAll('-', '')}`
    await recordCacheCleanup(a.db, [token, 'active-sessions-x', 'verification:y'])
    expect(await manifestKeys(a, [token])).toEqual([token])
    await dropManifests(a, [token])
    await recordCacheCleanup(a.db, ['active-sessions-x', 'verification:y'])
    expect(
      await a.db
        .$client`select id from verification where identifier like ${`${DELETION_CLEANUP_PREFIX}%`}
        and value like '%active-sessions-x%'`,
    ).toHaveLength(0)
  })

  it('数据库会话还在时照常取到；没带会话的访客请求不查库', async () => {
    const { db, queries } = recordingDb()
    const a = setup({ db, config })
    const user = await signUp(a, 'live')
    queries.length = 0
    expect(await sessionAt(a, withoutCookieCache(user.cookie), Date.now())).not.toBeNull()
    expect(queries.filter((q) => q.query.includes('from session where token'))).toHaveLength(1)
    queries.length = 0
    const visitor = await a.get('/get-session')
    expect(await visitor.text()).toBe('null')
    expect(queries).toEqual([])
    await db.$client.end()
  })
})

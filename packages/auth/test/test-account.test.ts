import { env } from 'cloudflare:workers'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { cookieHeader, mockTurnstile, PASSWORD, setup, signUpBody, testUsers } from './helpers.ts'

// 测试账号标记（exclude-test-accounts-from-metrics 决策 1、6）：测试域名注册时自动标记；
// 注册与资料更新写不了，会话接口与 Cookie 缓存都不带这个字段。

const marked = testUsers('test-account')
const real = testUsers('test-account', 'io')

beforeEach(() => {
  mockTurnstile()
})
afterAll(async () => {
  vi.restoreAllMocks()
  await marked.cleanup()
  await real.cleanup()
})

const flag = async (s: ReturnType<typeof setup>, id: string) =>
  (await s.db.query.user.findFirst({ where: (u, { eq }) => eq(u.id, id) }))?.testAccount

async function signUp(s: ReturnType<typeof setup>, address: string, extra = {}) {
  const res = await s.post('/sign-up/email', { ...signUpBody(address), ...extra })
  expect(res.status).toBe(200)
  return ((await res.json()) as { user: Record<string, unknown> & { id: string } }).user
}

describe('注册时自动标记', () => {
  it('示例域名与配置的测试域名自动标记，其他域名不标', async () => {
    const s = setup({ config: { admin: { testEmailDomains: ['auth-test.io'] } } })
    const example = await signUp(s, marked.email('example'))
    expect(await flag(s, example.id)).toBe(true)
    const configured = await signUp(s, real.email('configured'))
    expect(await flag(s, configured.id)).toBe(true)
    const plain = await signUp(setup(), real.email('test-lover'))
    expect(await flag(s, plain.id)).toBe(false)
    // 注册响应也不带这个字段
    expect(example).not.toHaveProperty('testAccount')
  })

  it('请求体里带上标记不生效', async () => {
    const s = setup()
    const user = await signUp(s, real.email('forged'), { testAccount: true })
    expect(await flag(s, user.id)).toBe(false)
  })
})

describe('普通用户读不到也改不了', () => {
  it('会话与 Cookie 缓存都不带标记，/update-user 改不了', async () => {
    const s = setup()
    const address = marked.email('hidden')
    const user = await signUp(s, address)
    const signIn = await s.post('/sign-in/email', { email: address, password: PASSWORD })
    expect(signIn.status).toBe(200)
    const { token } = (await signIn.json()) as { token: string }
    const cookie = cookieHeader(signIn)

    const session = await s.get('/get-session', { cookie })
    expect(JSON.stringify(await session.json())).not.toContain('testAccount')
    // Cookie 缓存是签名的 base64 JSON，解码后不应含该字段
    const cached = cookie
      .split('; ')
      .find((c) => c.includes('session_data'))
      ?.split('=')
      .slice(1)
      .join('=')
    expect(cached).toBeTruthy()
    const decoded = atob(decodeURIComponent(cached ?? '').split('.')[0] ?? '')
    expect(decoded).toContain(user.id)
    expect(decoded).not.toContain('testAccount')
    // KV 会话缓存是服务端内部存储（含完整用户行），不经任何接口返回，不在此限
    expect(await env.CACHE.get(`auth:${token}`)).toContain(token)

    // 没有 Cookie 缓存时会话从服务端缓存读出，返回前同样去掉这个字段
    const uncached = cookie
      .split('; ')
      .filter((c) => !c.includes('session_data'))
      .join('; ')
    const fromStore = await s.get('/get-session', { cookie: uncached })
    const body = JSON.stringify(await fromStore.json())
    expect(body).toContain(user.id)
    expect(body).not.toContain('testAccount')

    const update = await s.post('/update-user', { testAccount: false }, { cookie })
    expect(update.status).toBeGreaterThanOrEqual(200)
    expect(await flag(s, user.id)).toBe(true)
  })
})

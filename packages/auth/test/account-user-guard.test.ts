import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ACCOUNT_SWITCHED, ACCOUNT_USER_HEADER } from '../src/index.ts'
import { cookieHeader, mockTurnstile, PASSWORD, setup, signUpBody, testUsers } from './helpers.ts'

// 旧标签页换号：帐户页在 A 账号打开，另一标签页换成 B 登录后，旧页面带着 A 的用户 id 提交，
// 服务端按当前会话（B）核对，不一致时 409 拒绝，B 的资料与密码不变。

const users = testUsers('account-user')
beforeAll(() => users.start())
beforeEach(() => {
  mockTurnstile()
})
afterEach(() => vi.restoreAllMocks())
afterAll(() => users.cleanup())

async function signUp(s: ReturnType<typeof setup>, label: string) {
  const email = users.email(label)
  const res = await s.post('/sign-up/email', signUpBody(email))
  expect(res.status).toBe(200)
  const body = (await res.json()) as { user: { id: string; name: string } }
  return { email, id: body.user.id, name: body.user.name, cookie: cookieHeader(res) }
}

const userRow = (s: ReturnType<typeof setup>, id: string) =>
  s.db.query.user.findFirst({ where: (u, { eq }) => eq(u.id, id) })

describe('帐户页写入核对页面加载时的用户', () => {
  it('改资料：请求头是别的用户时 409 ACCOUNT_SWITCHED，资料不变；一致或不带请求头时照常保存', async () => {
    const s = setup()
    const a = await signUp(s, 'a')
    const b = await signUp(s, 'b')

    const stale = await s.post(
      '/update-user',
      { name: 'Written by stale tab' },
      { cookie: b.cookie, [ACCOUNT_USER_HEADER]: a.id },
    )
    expect(stale.status).toBe(409)
    expect(((await stale.json()) as { code: string }).code).toBe(ACCOUNT_SWITCHED)
    expect((await userRow(s, b.id))?.name).toBe(b.name)
    expect((await userRow(s, a.id))?.name).toBe(a.name)

    const same = await s.post(
      '/update-user',
      { name: 'Renamed' },
      { cookie: b.cookie, [ACCOUNT_USER_HEADER]: b.id },
    )
    expect(same.status).toBe(200)
    expect((await userRow(s, b.id))?.name).toBe('Renamed')

    const plain = await s.post('/update-user', { name: 'Plain' }, { cookie: b.cookie })
    expect(plain.status).toBe(200)
    expect((await userRow(s, b.id))?.name).toBe('Plain')
  })

  it('改密码：请求头是别的用户时 409，B 的密码不变', async () => {
    const s = setup()
    const a = await signUp(s, 'pw-a')
    const b = await signUp(s, 'pw-b')
    const res = await s.post(
      '/change-password',
      { currentPassword: PASSWORD, newPassword: 'another-long-password-9' },
      { cookie: b.cookie, [ACCOUNT_USER_HEADER]: a.id },
    )
    expect(res.status).toBe(409)
    expect(
      (await setup().post('/sign-in/email', { email: b.email, password: PASSWORD })).status,
    ).toBe(200)
  })
})

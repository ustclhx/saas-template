import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { fixtureDb, hydrated, message, register, simulateClientIp } from './fixtures.ts'
import { stubTurnstile } from './turnstile.ts'

// 旧标签页换号（@saas/auth/account-user）：帐户页在 A 账号打开，同一浏览器的另一标签页换成 B 登录，
// 旧标签页再保存资料或删号时提示账号已切换，B 的资料不变、B 的账号不被删除。

test('另一标签页换号后，旧帐户页的保存与删号都被拒绝', async ({ context }) => {
  const stale = await context.newPage()
  const other = await context.newPage()
  for (const page of [stale, other]) {
    await simulateClientIp(page)
    await stubTurnstile(page)
  }
  const a = `switch-a-${randomUUID()}@example.com`
  const b = `switch-b-${randomUUID()}@example.com`
  await register(stale, a, 'Alice Stale')
  await stale.goto('/account')
  await hydrated(stale)

  // 另一标签页注册并登录 B：同一浏览器的会话 Cookie 换成 B 的
  await register(other, b, 'Bob Current')

  const switched = message('account_errors_account_switched')
  await stale.getByLabel(message('account_profile_name'), { exact: true }).fill('Written by A tab')
  await stale.getByRole('button', { name: message('account_profile_submit'), exact: true }).click()
  await expect(stale.getByRole('alert').filter({ hasText: switched })).toBeVisible()

  await stale.getByLabel('Type DELETE to confirm').fill('DELETE')
  await stale.getByRole('button', { name: 'Delete account', exact: true }).click()
  await expect(stale.getByRole('alert').filter({ hasText: switched })).toBeVisible()

  const sql = fixtureDb()
  try {
    const rows = await sql<{ email: string; name: string }[]>`
      select email, name from "user" where email in (${a}, ${b})`
    expect(Object.fromEntries(rows.map((row) => [row.email, row.name]))).toEqual({
      [a]: 'Alice Stale',
      [b]: 'Bob Current',
    })
  } finally {
    await sql.end()
  }
  // B 仍然登录、账号仍在
  await other.goto('/app')
  await expect(other.getByTestId('current-user')).toContainText('Bob Current')
})

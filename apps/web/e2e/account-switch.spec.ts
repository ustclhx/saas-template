import { randomUUID } from 'node:crypto'
import { expect, type Page, test } from '@playwright/test'
import templateConfig from '../../../template.config.ts'
import { fixtureDb, hydrated, message, register, simulateClientIp } from './fixtures.ts'
import { stubTurnstile } from './turnstile.ts'

// 旧标签页换号（@saas/auth/account-user）：帐户页在 A 账号打开，同一浏览器的另一标签页换成 B 登录，
// 旧标签页再保存资料、切换全局语言或删号，每一步都等到自己的 409，提示账号已切换；B 的资料、语言与账号都不变。

/** 等下一次带 409 的响应（Better Auth 接口或 server function） */
const conflict = (page: Page) => page.waitForResponse((response) => response.status() === 409)

test('另一标签页换号后，旧帐户页的保存、语言切换与删号都被拒绝', async ({ context }) => {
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
  const profile = stale.getByRole('region', { name: message('account_profile_heading') })
  await profile
    .getByLabel(message('account_profile_name'), { exact: true })
    .fill('Written by A tab')
  const profileConflict = conflict(stale)
  await profile
    .getByRole('button', { name: message('account_profile_submit'), exact: true })
    .click()
  await profileConflict
  await expect(profile.getByRole('alert')).toHaveText(switched)

  const otherLocale = templateConfig.i18n.enabled
    ? templateConfig.i18n.locales.find((locale) => locale !== templateConfig.i18n.defaultLocale)
    : undefined
  if (otherLocale) {
    // 帐户页左下角的全局语言菜单（桌面宽度）
    await stale.getByRole('button', { name: message('i18n_language'), exact: true }).click()
    const languageConflict = conflict(stale)
    await stale.locator(`[role="menuitem"][hreflang="${otherLocale}"]`).click()
    await languageConflict
    await expect(stale.getByRole('alert').filter({ hasText: switched })).toHaveCount(2)
  }

  const deletion = stale.locator('section').filter({
    has: stale.getByRole('heading', { name: 'Delete account', exact: true }),
  })
  await deletion.getByLabel('Type DELETE to confirm').fill('DELETE')
  const deletionConflict = conflict(stale)
  await deletion.getByRole('button', { name: 'Delete account', exact: true }).click()
  await deletionConflict
  await expect(deletion.getByRole('alert')).toHaveText(switched)

  const sql = fixtureDb()
  try {
    const rows = await sql<{ email: string; name: string; locale: string | null }[]>`
      select email, name, locale from "user" where email in (${a}, ${b})`
    expect(Object.fromEntries(rows.map((row) => [row.email, [row.name, row.locale]]))).toEqual({
      [a]: ['Alice Stale', null],
      [b]: ['Bob Current', null],
    })
  } finally {
    await sql.end()
  }
  // B 仍然登录、账号仍在
  await other.goto('/app')
  await expect(other.getByTestId('current-user')).toContainText('Bob Current')
})

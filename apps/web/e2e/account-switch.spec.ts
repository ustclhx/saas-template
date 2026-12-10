import { randomUUID } from 'node:crypto'
import { expect, type Page, type Response, test } from '@playwright/test'
import { newId } from '@saas/shared'
import templateConfig from '../../../template.config.ts'
import {
  fixtureDb,
  hydrated,
  message,
  register,
  signOutFromAccountMenu,
  simulateClientIp,
} from './fixtures.ts'
import { stubTurnstile } from './turnstile.ts'

// 旧标签页换号（@saas/auth/account-user）：帐户页和团队删除页在 A 账号打开，同一浏览器的另一标签页换成 B 登录，
// 旧标签页再保存资料、切换全局语言、领取注册积分、删除团队或删号，每一步都经真实写入入口等到自己的
// 409 ACCOUNT_SWITCHED，提示账号已切换；A、B 的资料、语言、积分、团队与账号都不变。

/** 等下一次带 409 的响应（Better Auth 接口或 server function） */
const conflict = (page: Page) => page.waitForResponse((response) => response.status() === 409)

async function expectSwitched(response: Promise<Response>) {
  expect(await (await response).text()).toContain('ACCOUNT_SWITCHED')
}

test('另一标签页换号后，旧页面的保存、语言切换、领取积分、删团队与删号都被拒绝', async ({
  context,
}) => {
  // 多个标签页、多次注册与整页加载，开发服务器冷编译时接近或超过默认 30 秒
  test.setTimeout(120_000)
  const stale = await context.newPage()
  const staleTeam = await context.newPage()
  const other = await context.newPage()
  for (const page of [stale, staleTeam, other]) {
    await simulateClientIp(page)
    await stubTurnstile(page)
  }
  const a = `switch-a-${randomUUID()}@example.com`
  const b = `switch-b-${randomUUID()}@example.com`
  await register(stale, a, 'Alice Stale')
  // A 已验证邮箱（帐户页出现领取注册积分按钮），并拥有一个团队空间
  const teamId = newId()
  const teamSlug = `switch-${teamId}`
  const teamName = 'Switch Team'
  const setup = fixtureDb()
  try {
    const [owner] = await setup<{ id: string }[]>`
      update "user" set email_verified = true where email = ${a} returning id`
    if (!owner) throw new Error('Registered user missing from isolated database')
    await setup`insert into organization (id,name,slug) values (${teamId},${teamName},${teamSlug})`
    await setup`insert into member (id,organization_id,user_id,role) values (${newId()},${teamId},${owner.id},'owner')`
  } finally {
    await setup.end()
  }
  await stale.goto('/account')
  await hydrated(stale)
  // 与帐户页一致（account.functions.ts）：积分功能开着且注册赠送为正数时才有领取区块
  const bonus = templateConfig.credits.enabled && templateConfig.billing.signupBonusCredits > 0
  if (templateConfig.tenancy.multiTenant) {
    await staleTeam.goto(`/app/${teamSlug}/delete`)
    await hydrated(staleTeam)
  }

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

  if (bonus) {
    // 领取注册积分（server function claimSignupBonus）
    const signupCredits = stale
      .locator('section')
      .filter({ has: stale.getByRole('heading', { name: 'Signup credits', exact: true }) })
    const claimConflict = conflict(stale)
    await signupCredits.getByRole('button', { name: 'Claim signup credits', exact: true }).click()
    await expectSwitched(claimConflict)
    await expect(signupCredits.getByRole('status')).toHaveText(switched)
  }

  if (templateConfig.tenancy.multiTenant) {
    // 删除团队空间（server function removeWorkspace）
    await staleTeam
      .getByLabel(message('account_deletion_confirm_label').replace('{label}', teamName))
      .fill(teamName)
    const teamConflict = conflict(staleTeam)
    await staleTeam
      .getByRole('button', { name: message('account_deletion_submit_workspace'), exact: true })
      .click()
    await expectSwitched(teamConflict)
    await expect(staleTeam.getByRole('alert').filter({ hasText: switched })).toBeVisible()
  }

  // 删号（server function removeAccount）
  const deletion = stale.locator('section').filter({
    has: stale.getByRole('heading', {
      name: message('account_deletion_heading_account'),
      exact: true,
    }),
  })
  await deletion
    .getByLabel(message('account_deletion_confirm_label').replace('{label}', 'DELETE'))
    .fill('DELETE')
  const deletionConflict = conflict(stale)
  await deletion
    .getByRole('button', { name: message('account_deletion_submit_account'), exact: true })
    .click()
  await expectSwitched(deletionConflict)
  await expect(deletion.getByRole('alert')).toHaveText(switched)

  const sql = fixtureDb()
  try {
    const rows = await sql<{ email: string; name: string; locale: string | null }[]>`
      select email, name, locale from "user" where email in (${a}, ${b})`
    expect(Object.fromEntries(rows.map((row) => [row.email, [row.name, row.locale]]))).toEqual({
      [a]: ['Alice Stale', null],
      [b]: ['Bob Current', null],
    })
    // 团队空间仍在；A、B 都没领到注册积分
    expect(
      await sql`select id from organization where id = ${teamId} and deleted_at is null`,
    ).toHaveLength(1)
    expect(
      await sql`select g.id from credit_grant g join "user" u on u.id = g.workspace_id
        where g.source = 'signup' and u.email in (${a}, ${b})`,
    ).toHaveLength(0)
  } finally {
    await sql.end()
  }
  // B 仍然登录、账号仍在
  await other.goto('/app')
  await expect(other.getByTestId('current-user')).toContainText('Bob Current')
})

test('旧帐户页切换全局语言：封禁返回 403、已退出返回 401，提示后保持原语言', async ({
  context,
}) => {
  const otherLocale = templateConfig.i18n.enabled
    ? templateConfig.i18n.locales.find((locale) => locale !== templateConfig.i18n.defaultLocale)
    : undefined
  test.skip(!otherLocale, '只有一种语言，没有全局语言菜单')
  // 多个标签页、多次注册与整页加载，开发服务器冷编译时接近或超过默认 30 秒
  test.setTimeout(120_000)
  const stale = await context.newPage()
  const other = await context.newPage()
  for (const page of [stale, other]) {
    await simulateClientIp(page)
    await stubTurnstile(page)
  }
  const email = `switch-out-${randomUUID()}@example.com`
  await register(stale, email, 'Alice Stale')
  await other.goto('/app')
  await stale.goto('/account')
  await hydrated(stale)
  const lang = await stale.locator('html').getAttribute('lang')

  async function expectRejected(status: number, code: string, text: string) {
    await stale.getByRole('button', { name: message('i18n_language'), exact: true }).click()
    const rejected = stale.waitForResponse((response) => response.status() === status)
    await stale.locator(`[role="menuitem"][hreflang="${otherLocale}"]`).click()
    expect(await (await rejected).text()).toContain(code)
    await expect(stale.getByRole('alert').filter({ hasText: text })).toBeVisible()
    // 菜单收起，不盖住提示
    await expect(stale.getByRole('menu')).toHaveCount(0)
    await expect(stale).toHaveURL(/\/account\/?$/)
    expect(await stale.locator('html').getAttribute('lang')).toBe(lang)
  }

  const sql = fixtureDb()
  try {
    await sql`update "user" set banned = true where email = ${email}`
    await expectRejected(403, 'USER_BANNED', message('account_errors_user_banned'))
    await sql`update "user" set banned = false where email = ${email}`
    await signOutFromAccountMenu(other, 'Alice Stale')
    await expectRejected(401, 'SESSION_REQUIRED', message('account_errors_session_required'))
    const [row] = await sql`select locale from "user" where email = ${email}`
    expect(row?.locale).toBeNull()
  } finally {
    await sql.end()
  }
})

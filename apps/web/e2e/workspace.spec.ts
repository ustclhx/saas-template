import { randomUUID } from 'node:crypto'
import { expect, type Page, test } from '@playwright/test'
import { PERSONAL_WORKSPACE_NAME } from '@saas/auth'
import templateConfig from '../../../template.config.ts'
import { SIGNED_IN_KEY } from '../src/features/i18n/home-locale.ts'
import {
  APP_URL,
  emailCode,
  emailLink,
  fixtureDb,
  hydrated,
  login,
  loginOtp,
  message,
  register,
  seedWorkspaceSeats,
  simulateClientIp,
  verifyInvitation,
} from './fixtures.ts'
import { enabledLocales, localePath } from './locales.ts'
import { chooseOption } from './select.ts'
import { stubTurnstile } from './turnstile.ts'
import { switchWorkspace } from './workspace-switch.ts'

test('workspace creation, invitation entry and personal switching obey tenancy flag', async ({
  page,
}) => {
  // 多空间时本用例是完整旅程：两个账号注册、多次重新登录、邀请与成员管理，整页加载二十余次。
  // dev server 下远超 30 秒默认时限，此前表现为在重新登录处超时（#92）；单空间分支很快结束
  if (templateConfig.tenancy.multiTenant) test.setTimeout(240_000)
  await simulateClientIp(page)
  await stubTurnstile(page)
  await page.goto('/register')
  const form = page.getByRole('form', { name: 'Create an account' })
  const key = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
  await form.getByLabel('Name', { exact: true }).fill('Workspace Owner')
  await form.getByLabel('Email', { exact: true }).fill(`team-${key}@example.com`)
  await form.getByLabel('Password', { exact: true }).fill('correct-horse-battery')
  await form.getByRole('button', { name: 'Create account' }).click()
  await expect(page).toHaveURL(/\/app\/u-/)
  const personalUrl = page.url()
  const ownerEmail = `team-${key}@example.com`
  await page.goto('/account')
  await page.waitForLoadState('networkidle')
  await page
    .getByRole('region', { name: message('account_verification_heading') })
    .getByRole('button')
    .click()
  await expect(
    page.getByText('Verification email sent. Check your inbox and open the link.'),
  ).toBeVisible()
  await page.goto(await emailLink(ownerEmail))
  await expect(page.getByText('Your email address is verified.')).toBeVisible()
  await page.context().clearCookies()
  await login(page, ownerEmail)
  await expect(page).toHaveURL(APP_URL)
  if (!templateConfig.tenancy.multiTenant) {
    await expect(page.getByLabel(message('workspace_switch_label'))).toHaveCount(0)
    await expect(page.getByRole('button', { name: message('workspace_create_team') })).toHaveCount(
      0,
    )
    await page.getByRole('link', { name: message('app_workspace_settings') }).click()
    await expect(page).toHaveTitle(message('app_workspace_settings'))
    await expect(page.getByRole('form', { name: message('workspace_invite_form') })).toHaveCount(0)
    const sql = fixtureDb()
    const id = randomUUID()
    const slug = `readonly-${key}`
    try {
      const [owner] = await sql`select id from "user" where email = ${ownerEmail}`
      if (!owner) throw new Error('Registered owner missing from isolated database')
      await sql`insert into organization (id, name, slug, created_at, is_personal) values (${id}, 'Existing Team', ${slug}, now(), false)`
      await sql`insert into member (id, organization_id, user_id, role, created_at) values (${randomUUID()}, ${id}, ${owner.id}, 'owner', now())`
      await page.goto(`/app/${slug}/settings`)
      await expect(page.getByRole('status').last()).toHaveText(message('app_readonly'))
      await expect(page.getByRole('form', { name: message('workspace_invite_form') })).toHaveCount(
        0,
      )
      await expect(page.getByLabel(message('workspace_switch_label'))).toHaveCount(0)
      await page.goto('/account')
      await expect(page).toHaveTitle(message('app_shell_account_settings'))
      await expect(page.getByRole('button', { name: 'Save profile' })).toBeEnabled()
      await page.screenshot({ path: test.info().outputPath('tenancy-disabled.png') })
    } finally {
      await sql`delete from member where organization_id = ${id}`
      await sql`delete from organization where id = ${id}`
      await sql.end()
    }
    return
  }
  await page.getByRole('button', { name: message('workspace_create_team') }).click()
  await page.getByLabel(message('workspace_create_name'), { exact: true }).fill('Browser Team')
  await page.getByLabel(message('workspace_create_url'), { exact: true }).fill(`browser-${key}`)
  await page.getByRole('button', { name: message('workspace_create_submit'), exact: true }).click()
  await expect(page).toHaveURL(new RegExp(`/app/browser-${key}$`))
  await seedWorkspaceSeats(`browser-${key}`)
  await page.getByRole('link', { name: message('app_workspace_settings') }).click()
  await page.getByLabel(message('workspace_invite_email')).fill(`invite-${key}@example.com`)
  let invitationId = ''
  await page.route('**/api/auth/organization/invite-member', async (route) => {
    const response = await route.fetch()
    const invitation = (await response.json()) as { id: string }
    invitationId = invitation.id
    await route.fulfill({ response })
  })
  await page.getByRole('button', { name: message('workspace_invite_submit') }).click()
  await expect(page.getByText(`invite-${key}@example.com`, { exact: false })).toBeVisible()
  // 侧边栏布局在账户切换菜单切换；顶部布局沿用页面上的切换账户下拉
  if (templateConfig.ui.appLayout === 'sidebar')
    await switchWorkspace(page, `${PERSONAL_WORKSPACE_NAME} · ${message('app_personal_workspace')}`)
  else
    await chooseOption(
      page.getByRole('combobox', { name: message('workspace_switch_label') }),
      message('workspace_switch_personal').replace('{name}', PERSONAL_WORKSPACE_NAME),
    )
  await expect(page).toHaveURL(personalUrl)
  await expect(page.getByTestId('workspace-name')).toHaveText(PERSONAL_WORKSPACE_NAME)
  await page.goto(`/accept-invitation?id=${invitationId}`)
  await expect(page.getByRole('alert')).toHaveText(message('workspace_error_invitation_recipient'))
  await expect(page.getByText('Browser Team')).toHaveCount(0)
  await page.context().clearCookies()
  await page.goto('/register')
  const recipient = page.getByRole('form', { name: 'Create an account' })
  await recipient.getByLabel('Name', { exact: true }).fill('Invited Member')
  await recipient.getByLabel('Email', { exact: true }).fill(`invite-${key}@example.com`)
  await recipient.getByLabel('Password', { exact: true }).fill('correct-horse-battery')
  await recipient.getByRole('button', { name: 'Create account' }).click()
  await expect(page).toHaveURL(/\/app\/u-/)
  await page.context().clearCookies()
  await page.goto(`/accept-invitation?id=${invitationId}`)
  await expect(page).toHaveURL(/\/login\?redirect=/)
  await login(page, `invite-${key}@example.com`, page.url())
  await expect(page).toHaveURL(new RegExp(`/accept-invitation\\?id=${invitationId}$`))
  await verifyInvitation(page, `invite-${key}@example.com`, invitationId, 'Browser Team')
  if (templateConfig.auth.emailOtp) {
    await page.context().clearCookies()
    await page.goto(`/accept-invitation?id=${invitationId}`)
    await expect(page).toHaveURL(/\/login\?redirect=/)
    await loginOtp(page, `invite-${key}@example.com`, page.url())
    await expect(page).toHaveURL(new RegExp(`/accept-invitation\\?id=${invitationId}$`))
  }
  await page.getByRole('button', { name: 'Accept invitation' }).click()
  await expect(page).toHaveURL(new RegExp(`/app/browser-${key}$`))
  await page.getByRole('link', { name: message('app_workspace_settings') }).click()
  await expect(page.getByRole('form', { name: message('workspace_invite_form') })).toHaveCount(0)
  await expect(
    page.getByRole('button', { name: message('workspace_remove_action'), exact: true }),
  ).toHaveCount(0)
  const teamSettings = page.url()
  await page.context().clearCookies()
  await login(page, ownerEmail)
  await page.goto(teamSettings)
  await chooseOption(
    page.getByRole('combobox', {
      name: message('workspace_member_role').replace('{name}', 'Invited Member'),
    }),
    message('workspace_role_admin'),
  )
  await expect(
    page.getByText(
      `Invited Member (invite-${key}@example.com) · ${message('workspace_role_admin')}`,
      { exact: true },
    ),
  ).toBeVisible()
  await page.getByLabel(message('workspace_invite_email')).fill(`revoke-${key}@example.com`)
  await page.getByRole('button', { name: message('workspace_invite_submit') }).click()
  const revoked = page.getByRole('listitem').filter({ hasText: `revoke-${key}@example.com` })
  await revoked.getByRole('button', { name: message('workspace_invitation_revoke') }).click()
  await expect(revoked).toContainText(message('workspace_invitation_canceled'))
  let transferRequests = 0
  page.on('request', (request) => {
    if (request.url().endsWith('/api/auth/organization/transfer-owner')) transferRequests += 1
  })
  const transferButton = page.getByRole('button', {
    name: message('workspace_transfer_action'),
    exact: true,
  })
  await transferButton.click()
  const transferDialog = page.getByRole('alertdialog', {
    name: message('workspace_transfer_confirm_title'),
  })
  await expect(transferDialog).toContainText(
    message('workspace_transfer_confirm_description').replace('{name}', 'Invited Member'),
  )
  await transferDialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(transferDialog).toHaveCount(0)
  await expect(transferButton).toBeFocused()
  expect(transferRequests).toBe(0)
  await page.reload()
  await expect(
    page.getByText(
      `Invited Member (invite-${key}@example.com) · ${message('workspace_role_admin')}`,
      { exact: true },
    ),
  ).toBeVisible()
  await transferButton.click()
  await transferDialog
    .getByRole('button', { name: message('workspace_transfer_action'), exact: true })
    .click()
  await expect(transferDialog).toHaveCount(0)
  expect(transferRequests).toBe(1)
  await expect(
    page.getByText(
      `Invited Member (invite-${key}@example.com) · ${message('workspace_role_owner')}`,
      { exact: true },
    ),
  ).toBeVisible()
  await expect(
    page.getByRole('button', { name: message('workspace_transfer_action') }),
  ).toHaveCount(0)
  await page.context().clearCookies()
  await simulateClientIp(page)
  if (templateConfig.auth.emailOtp) await loginOtp(page, `invite-${key}@example.com`)
  else await login(page, `invite-${key}@example.com`)
  await page.goto(teamSettings)
  const oldOwner = page.getByRole('listitem').filter({ hasText: ownerEmail })
  let removeRequests = 0
  page.on('request', (request) => {
    if (request.url().endsWith('/api/auth/organization/remove-member')) removeRequests += 1
  })
  const removeButton = oldOwner.getByRole('button', {
    name: message('workspace_remove_action'),
    exact: true,
  })
  await removeButton.click()
  const removeDialog = page.getByRole('alertdialog', {
    name: message('workspace_remove_confirm_title'),
  })
  await expect(removeDialog).toContainText(
    message('workspace_remove_confirm_description').replace('{name}', 'Workspace Owner'),
  )
  await removeDialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(removeDialog).toHaveCount(0)
  await expect(removeButton).toBeFocused()
  expect(removeRequests).toBe(0)
  await page.reload()
  await expect(oldOwner).toBeVisible()
  let releaseFailure = () => {}
  const heldFailure = new Promise<void>((resolve) => {
    releaseFailure = resolve
  })
  const removalUrl = '**/api/auth/organization/remove-member'
  await page.route(removalUrl, async (route) => {
    await heldFailure
    await route.fulfill({ status: 403, json: { code: 'WORKSPACE_PERMISSION' } })
  })
  await removeButton.click()
  await removeDialog
    .getByRole('button', { name: message('workspace_remove_action'), exact: true })
    .click()
  await expect(removeDialog.getByRole('button', { name: 'Cancel', exact: true })).toBeDisabled()
  await expect(
    removeDialog.getByRole('button', { name: message('workspace_remove_action'), exact: true }),
  ).toBeDisabled()
  await page.keyboard.press('Escape')
  await expect(removeDialog).toBeVisible()
  releaseFailure()
  await expect(removeDialog).toHaveCount(0)
  await expect(page.getByRole('alert')).toHaveText(message('workspace_error_workspace_permission'))
  await expect(oldOwner).toBeVisible()
  expect(removeRequests).toBe(1)
  await page.unroute(removalUrl)
  await removeButton.click()
  await removeDialog
    .getByRole('button', { name: message('workspace_remove_action'), exact: true })
    .click()
  await expect(removeDialog).toHaveCount(0)
  await expect(oldOwner).toHaveCount(0)
  expect(removeRequests).toBe(2)
  await page.screenshot({ path: test.info().outputPath('team-member-management.png') })
  await page.context().clearCookies()
  await login(page, ownerEmail)
  await page.goto(teamSettings)
  await expect(page.getByRole('form', { name: message('workspace_invite_form') })).toHaveCount(0)
  await expect(page.getByText('Browser Team', { exact: true })).toHaveCount(0)
})

/** 直接写库造一份待接受的团队邀请；页面上建团队、发邀请由上面的用例覆盖 */
async function insertInvitation(email: string) {
  const sql = fixtureDb()
  const [inviter, team, id] = [randomUUID(), randomUUID(), randomUUID()]
  const slug = `invited-${team.slice(0, 8)}`
  try {
    await sql`insert into "user" (id, name, email, email_verified, created_at, updated_at) values (${inviter}, 'Inviter', ${`inviter-${team}@example.com`}, true, now(), now())`
    await sql`insert into organization (id, name, slug, created_at, is_personal) values (${team}, 'Invited Team', ${slug}, now(), false)`
    await sql`insert into member (id, organization_id, user_id, role, created_at) values (${randomUUID()}, ${team}, ${inviter}, 'owner', now())`
    await sql`insert into invitation (id, organization_id, email, role, status, expires_at, inviter_id) values (${id}, ${team}, ${email}, 'member', 'pending', now() + interval '1 day', ${inviter})`
  } finally {
    await sql.end()
  }
  await seedWorkspaceSeats(slug)
  return { slug, id }
}

/** 注册一个邮箱已验证的账号（此时已登录），再给它一份待接受的邀请 */
async function invitedAccount(page: Page) {
  const email = `invited-${randomUUID()}@example.com`
  await register(page, email)
  const sql = fixtureDb()
  try {
    await sql`update "user" set email_verified = true where email = ${email}`
  } finally {
    await sql.end()
  }
  return { email, invitation: await insertInvitation(email) }
}

const relativeUrl = (page: Page) => page.url().slice(new URL(page.url()).origin.length)

for (const locale of enabledLocales) {
  const invitationPage = (id: string) => localePath(locale, `/accept-invitation?id=${id}`)
  const text = (key: string) => message(key, locale)

  /** 打开邀请，等到同一语言、带着这份邀请的登录页 */
  async function openInvitation(page: Page, id: string) {
    await page.goto(invitationPage(id))
    await expect
      .poll(() => relativeUrl(page))
      .toBe(localePath(locale, `/login?redirect=${encodeURIComponent(invitationPage(id))}`))
    await hydrated(page)
  }

  /** 邀请页显示这份邀请；开着团队空间时接受它并进入团队 */
  async function accept(page: Page, { slug, id }: { slug: string; id: string }) {
    await expect.poll(() => relativeUrl(page)).toBe(invitationPage(id))
    await expect(page.locator('html')).toHaveAttribute('lang', locale)
    await expect(page.getByText('Invited Team', { exact: false })).toBeVisible()
    if (!templateConfig.tenancy.multiTenant) return
    await hydrated(page)
    await page.getByRole('button', { name: text('auth_accept_invitation'), exact: true }).click()
    await expect(page).toHaveURL(new RegExp(`/app/${slug}$`))
  }

  test(`没注册的收件人从邀请去注册，验证邮箱后接受同一份邀请：${locale}`, async ({ page }) => {
    test.skip(!templateConfig.auth.emailPassword, 'auth.emailPassword 已关闭')
    test.setTimeout(120_000)
    await simulateClientIp(page)
    await stubTurnstile(page)
    const email = `invited-${randomUUID()}@example.com`
    const invitation = await insertInvitation(email)
    await openInvitation(page, invitation.id)
    await page.getByRole('link', { name: text('auth_sign_up'), exact: true }).click()
    const form = page.getByRole('form', { name: text('auth_create_an_account') })
    await form.getByLabel(text('auth_name'), { exact: true }).fill('Invited Member')
    await form.getByLabel(text('auth_email'), { exact: true }).fill(email)
    await form.getByLabel(text('auth_password'), { exact: true }).fill('correct-horse-battery')
    await form.getByRole('button', { name: text('auth_create_account') }).click()
    if (templateConfig.auth.requireEmailVerification) {
      // 注册后还没登录：验证邮件先到结果页，「继续」回到邀请
      await page.goto(await emailLink(email))
      await page.getByRole('link', { name: text('auth_continue'), exact: true }).click()
    } else {
      // 注册即登录：直接回到邀请，在邀请页验证邮箱
      await expect
        .poll(() => relativeUrl(page), { timeout: 15_000 })
        .toBe(invitationPage(invitation.id))
      await hydrated(page)
      await page.getByRole('button', { name: text('auth_send_verification_email') }).click()
      await expect(page.getByRole('status')).toBeVisible()
      await page.goto(await emailLink(email))
    }
    await accept(page, invitation)
  })

  test(`没注册的收件人从邀请用邮箱验证码登录，直接回到同一份邀请：${locale}`, async ({ page }) => {
    test.skip(!templateConfig.auth.emailOtp, 'auth.emailOtp 已关闭')
    test.setTimeout(120_000)
    await simulateClientIp(page)
    await stubTurnstile(page)
    const email = `invited-${randomUUID()}@example.com`
    const invitation = await insertInvitation(email)
    await openInvitation(page, invitation.id)
    if (templateConfig.auth.emailPassword)
      await page.getByRole('button', { name: text('auth_sign_in_with_email_code') }).click()
    await page.getByLabel(text('auth_email'), { exact: true }).fill(email)
    await page.getByRole('button', { name: text('auth_send_code') }).click()
    await page
      .getByRole('textbox', { name: text('auth_verification_code'), exact: true })
      .fill(await emailCode(email))
    await page.getByRole('button', { name: text('auth_sign_in'), exact: true }).click()
    await accept(page, invitation)
  })

  test(`没注册的收件人从邀请用登录链接，直接回到同一份邀请：${locale}`, async ({ page }) => {
    test.skip(!templateConfig.auth.magicLink, 'auth.magicLink 已关闭')
    test.setTimeout(120_000)
    await simulateClientIp(page)
    await stubTurnstile(page)
    const email = `invited-${randomUUID()}@example.com`
    const invitation = await insertInvitation(email)
    await openInvitation(page, invitation.id)
    if (templateConfig.auth.emailPassword || templateConfig.auth.emailOtp)
      await page.getByRole('button', { name: text('auth_sign_in_with_magic_link') }).click()
    await page.getByLabel(text('auth_email'), { exact: true }).fill(email)
    await page.getByRole('button', { name: text('auth_send_magic_link') }).click()
    await expect(page.getByRole('status')).toBeVisible()
    await page.goto(await emailLink(email, 'magic-link'))
    await accept(page, invitation)
  })

  test(`从邀请去找回密码，重置后登录回到同一份邀请：${locale}`, async ({ page }) => {
    test.skip(!templateConfig.auth.emailPassword, 'auth.emailPassword 已关闭')
    test.setTimeout(120_000)
    await simulateClientIp(page)
    await stubTurnstile(page)
    const { invitation, email } = await invitedAccount(page)
    await page.context().clearCookies()
    await openInvitation(page, invitation.id)
    const kept = `redirect=${encodeURIComponent(invitationPage(invitation.id))}`
    const forgot = localePath(locale, `/forgot-password?${kept}`)
    await page.getByRole('link', { name: text('auth_forgot_password_link'), exact: true }).click()
    await expect.poll(() => relativeUrl(page)).toBe(forgot)
    // 地址先变、页面后换：在找回密码的表单里填，免得填进还没换掉的登录页
    const request = page.getByRole('form', { name: text('auth_reset_your_password') })
    await request.getByLabel(text('auth_email'), { exact: true }).fill(email)
    await request.getByRole('button', { name: text('auth_send_reset_link') }).click()
    await expect(page.getByRole('status')).toBeVisible()
    const link = await emailLink(email, 'reset-password')

    // 链接失效：重新申请仍带着邀请
    await page.goto(link.replace(/reset-password\/[^?]+/, 'reset-password/invalid'))
    await expect
      .poll(() => relativeUrl(page))
      .toBe(localePath(locale, `/reset-password?${kept}&error=INVALID_TOKEN`))
    await page.getByRole('link', { name: text('auth_request_a_new_link'), exact: true }).click()
    await expect.poll(() => relativeUrl(page)).toBe(forgot)

    await page.goto(link)
    await hydrated(page)
    for (const key of ['auth_new_password', 'auth_confirm_new_password'])
      await page.getByLabel(text(key), { exact: true }).fill('another-horse-battery')
    await page.getByRole('button', { name: text('auth_update_password') }).click()
    await page.getByRole('link', { name: text('auth_sign_in'), exact: true }).click()
    const form = page.getByRole('form', { name: text('auth_sign_in_with_password') })
    await form.getByLabel(text('auth_email'), { exact: true }).fill(email)
    await form.getByLabel(text('auth_password'), { exact: true }).fill('another-horse-battery')
    await form.getByRole('button', { name: text('auth_sign_in'), exact: true }).click()
    await accept(page, invitation)
  })

  for (const other of enabledLocales.filter((value) => value !== locale)) {
    test(`带着邀请的各页切换语言：${locale} → ${other}`, async ({ page }) => {
      test.setTimeout(120_000)
      await simulateClientIp(page)
      await stubTurnstile(page)
      const { invitation } = await invitedAccount(page)
      const requests: string[] = []
      page.on('request', (request) => requests.push(request.url()))
      const invited = (language: string) =>
        `redirect=${encodeURIComponent(localePath(language, `/accept-invitation?id=${invitation.id}`))}`
      const results: Record<string, string> = {}
      const expected: Record<string, string> = {}
      for (const [path, from, to] of [
        ['/accept-invitation', `id=${invitation.id}`, `id=${invitation.id}`],
        ['/login', invited(locale), invited(other)],
        [
          '/login',
          `${invited(locale)}&error=TOKEN_EXPIRED`,
          `${invited(other)}&error=TOKEN_EXPIRED`,
        ],
        ['/register', invited(locale), invited(other)],
        ['/forgot-password', invited(locale), invited(other)],
        ['/verify-email', invited(locale), invited(other)],
        // 不带错误码的话，验证失败会变成验证成功
        ['/verify-email', 'error=TOKEN_EXPIRED', 'error=TOKEN_EXPIRED'],
        // 重置令牌不随切换语言再发一次
        ['/reset-password', `${invited(locale)}&token=SECRET-TOKEN`, invited(other)],
      ] as const) {
        await page.goto(localePath(locale, `${path}?${from}`))
        await hydrated(page)
        requests.length = 0
        await page.getByRole('button', { name: text('i18n_language'), exact: true }).click()
        await page
          .getByRole('menuitem')
          .and(page.locator(`[hreflang="${other}"]`))
          .click()
        await expect(page.locator('html')).toHaveAttribute('lang', other)
        await hydrated(page)
        results[`${path}?${from}`] = relativeUrl(page)
        expected[`${path}?${from}`] = localePath(other, `${path}?${to}`)
        expect(requests.filter((url) => url.includes('SECRET-TOKEN'))).toEqual([])
        if (path === '/accept-invitation') {
          await expect.soft(page.getByText('Invited Team', { exact: false })).toBeVisible()
          await page.context().clearCookies()
        }
      }
      expect(results).toEqual(expected)
    })

    test(`登录过的人在重置密码页操作、切换语言，令牌只用来重置密码：${locale} → ${other}`, async ({
      page,
    }) => {
      test.setTimeout(120_000)
      const token = 'SECRET-TOKEN'
      const { invitation } = await invitedAccount(page)
      // 进过工作台才算登录过：等它写下登录标记
      await page.goto('/app')
      await page.waitForFunction((key) => localStorage.getItem(key), SIGNED_IN_KEY)
      const invited = (language: string) =>
        `redirect=${encodeURIComponent(localePath(language, `/accept-invitation?id=${invitation.id}`))}`
      const address = localePath(locale, `/reset-password?${invited(locale)}&token=${token}`)
      // 直接记浏览器实际发出的请求与请求头：页面跳走后，Playwright 的 allHeaders() 等不到已取消请求的头
      const sent = new Map<string, { name: string; text: string }>()
      const headers: { id: string; text: string }[] = []
      const saves: string[] = []
      const network = await page.context().newCDPSession(page)
      network.on('Network.requestWillBeSent', ({ requestId, request }) => {
        const { pathname } = new URL(request.url)
        sent.set(requestId, {
          name: `${request.method} ${pathname}`,
          text: request.url + (request.postData ?? ''),
        })
        if (request.method === 'POST' && pathname.startsWith('/_serverFn/')) saves.push(requestId)
      })
      network.on('Network.requestWillBeSentExtraInfo', ({ requestId, headers: values }) =>
        headers.push({ id: requestId, text: JSON.stringify(values) }),
      )
      await network.send('Network.enable')
      await page.goto(address)
      await hydrated(page)
      // 提交：令牌只在请求体里；链接悬停会预取下一页
      for (const key of ['auth_new_password', 'auth_confirm_new_password'])
        await page.getByLabel(text(key), { exact: true }).fill('another-horse-battery')
      await page.getByRole('button', { name: text('auth_update_password') }).click()
      await expect(page.getByRole('alert')).toBeVisible()
      await page.getByRole('link', { name: text('auth_back_to_sign_in'), exact: true }).hover()

      // 登录过的人切换语言先保存到账号，再打开新语言的页面
      await page.getByRole('button', { name: text('i18n_language'), exact: true }).click()
      await page
        .getByRole('menuitem')
        .and(page.locator(`[hreflang="${other}"]`))
        .click()
      await expect(page.locator('html')).toHaveAttribute('lang', other)
      await hydrated(page)
      expect(relativeUrl(page)).toBe(localePath(other, `/reset-password?${invited(other)}`))

      const saved = headers.find(({ id }) => id === saves[0])
      const { Referer: referer } = JSON.parse(saved?.text ?? '{}')
      expect(new URL(referer).pathname).toBe(localePath(locale, '/reset-password'))
      expect(headers.filter(({ text }) => text.includes(token))).toEqual([])
      expect(
        [...sent.values()].filter(({ text }) => text.includes(token)).map(({ name }) => name),
      ).toEqual([`GET ${localePath(locale, '/reset-password')}`, 'POST /api/auth/reset-password'])
    })
  }
}

import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { PERSONAL_WORKSPACE_NAME } from '@saas/auth'
import templateConfig from '../../../template.config.ts'
import {
  APP_URL,
  emailLink,
  fixtureDb,
  login,
  loginOtp,
  message,
  seedWorkspaceSeats,
  simulateClientIp,
  verifyInvitation,
} from './fixtures.ts'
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

import { randomUUID } from 'node:crypto'
import { expect, type Page, test } from '@playwright/test'
import { capture, grant, hold } from '@saas/credits'
import { DEFAULT_FREE_FEATURES } from '@saas/entitlements'
import { actionDb, actor } from './billing-actions-helper.ts'
import {
  adminMessage,
  fixtureDb,
  grantStepUp,
  message,
  register,
  simulateClientIp,
} from './fixtures.ts'
import { chooseOption } from './select.ts'
import { stubTurnstile } from './turnstile.ts'

/** 调用浏览器实际导入的 Start 客户端桩，POST 仍进入真实服务端中间件与 handler。 */
async function checkout(page: Page, slug: string) {
  return page.evaluate(
    async ({ slug, priceId, idempotencyKey }) => {
      const source = '/src/features/billing/customer.functions.ts'
      const { checkoutCustomer } = await import(source)
      try {
        return {
          rejected: false,
          value: await checkoutCustomer({
            data: { slug, provider: 'stripe', planPriceId: priceId, idempotencyKey },
          }),
        }
      } catch (error) {
        return {
          rejected: true,
          message: error instanceof Error ? error.message : JSON.stringify(error),
        }
      }
    },
    { slug, priceId: randomUUID(), idempotencyKey: randomUUID() },
  )
}

async function makeAdmin(page: Page) {
  await simulateClientIp(page)
  await stubTurnstile(page)
  const email = `admin-users-${randomUUID()}@example.com`
  await register(page, email, 'Platform admin')
  const identity = await actor(email)
  const sql = fixtureDb()
  try {
    await sql`update "user" set role='admin' where id=${identity.userId}`
    await grantStepUp(sql, identity.userId)
  } finally {
    await sql.end()
  }
  return { ...identity, email }
}

async function banForm(page: Page, reason: string, button: string) {
  await page.getByLabel('Reason', { exact: true }).fill(reason)
  await page
    .getByRole('checkbox', { name: 'I confirm this user status change', exact: true })
    .check()
  await page.getByRole('button', { name: button, exact: true }).click()
}

test('用户封禁后旧会话结账立即被拒绝，解封与自封禁约束可用', async ({ page, browser }) => {
  // CI（Nightly 11-28～11-30）实测 24.6–27.7 秒，已用掉默认 30 秒预算的 80% 以上（#391）
  test.slow()
  const admin = await makeAdmin(page)
  const context = await browser.newContext()
  const targetPage = await context.newPage()
  const sql = fixtureDb()
  try {
    await simulateClientIp(targetPage)
    await stubTurnstile(targetPage)
    const email = `ban-target-${randomUUID()}@example.com`
    await register(targetPage, email)
    const target = await actor(email)
    await page.goto('/admin/users')
    await page.getByLabel('Search users').fill(email)
    await page.getByRole('button', { name: 'Apply', exact: true }).click()
    await page.getByRole('link', { name: email, exact: true }).click()
    await expect(
      page.getByText(adminMessage('admin_label_login_credential'), { exact: true }),
    ).toBeVisible()
    await banForm(page, 'Abuse investigation', 'Ban user')
    await expect(page.getByText('User banned.', { exact: true })).toBeVisible()
    expect((await checkout(targetPage, target.slug)).rejected).toBe(true)
    expect(
      await sql`select id from purchase where workspace_id=${target.workspaceId}`,
    ).toHaveLength(0)
    await banForm(page, 'Appeal accepted', 'Unban user')
    await expect(page.getByText('User unbanned.', { exact: true })).toBeVisible()
    const audit =
      await sql`select actor_user_id,action,meta from audit_log where target_id=${target.userId} and action in ('user.banned','user.unbanned') order by created_at`
    expect(audit).toMatchObject([
      {
        actor_user_id: admin.userId,
        action: 'user.banned',
        meta: { reason: 'Abuse investigation' },
      },
      { actor_user_id: admin.userId, action: 'user.unbanned', meta: { reason: 'Appeal accepted' } },
    ])
    await page.goto(`/admin/users/${admin.userId}`)
    await page.getByLabel('Reason', { exact: true }).fill('Self ban')
    await page
      .getByRole('checkbox', { name: 'I confirm this user status change', exact: true })
      .check()
    await expect(page.getByRole('button', { name: 'Ban user', exact: true })).toBeDisabled()
    await expect(page.getByRole('button', { name: 'Impersonate user' })).toBeDisabled()
    const direct = await page.request.post('/api/auth/admin/ban-user', {
      data: { userId: admin.userId, banReason: 'Self ban' },
    })
    expect(direct.status()).toBe(403)
  } finally {
    await sql.end()
    await context.close()
  }
})

test('示例邮箱注册的账号自动标为测试账号，可移除与重新标记，列表按标记筛选', async ({
  page,
  browser,
}) => {
  test.slow()
  await makeAdmin(page)
  const context = await browser.newContext()
  const targetPage = await context.newPage()
  const sql = fixtureDb()
  try {
    await simulateClientIp(targetPage)
    await stubTurnstile(targetPage)
    const email = `test-account-${randomUUID()}@example.com`
    await register(targetPage, email)
    const target = await actor(email)
    const flag = async () =>
      (await sql`select test_account from "user" where id=${target.userId}`)[0]?.test_account
    const filter = async (option: 'admin_test_accounts_only' | 'admin_test_accounts_exclude') => {
      await page.goto(`/admin/users?q=${encodeURIComponent(email)}`)
      await chooseOption(
        page.getByRole('combobox', { name: adminMessage('admin_test_accounts'), exact: true }),
        adminMessage(option),
      )
      await page.getByRole('button', { name: adminMessage('admin_apply'), exact: true }).click()
      await expect(page).toHaveURL(/test=(only|exclude)/)
    }
    const confirm = async (
      name: 'admin_test_account_mark' | 'admin_test_account_unmark',
      body: 'admin_test_account_mark_confirm' | 'admin_test_account_unmark_confirm',
    ) => {
      await page.getByRole('button', { name: adminMessage(name), exact: true }).click()
      const dialog = page.getByRole('alertdialog')
      await expect(dialog).toContainText(adminMessage(body))
      await dialog.getByRole('button', { name: adminMessage(name), exact: true }).click()
      await expect(dialog).toHaveCount(0)
    }

    await filter('admin_test_accounts_only')
    const row = page.getByRole('row').filter({ hasText: email })
    await expect(row).toContainText(adminMessage('admin_test_account_badge'))
    await page.getByRole('link', { name: email, exact: true }).click()
    await confirm('admin_test_account_unmark', 'admin_test_account_unmark_confirm')
    await expect(
      page.getByRole('button', { name: adminMessage('admin_test_account_mark'), exact: true }),
    ).toBeVisible()
    expect(await flag()).toBe(false)

    await filter('admin_test_accounts_exclude')
    await page.getByRole('link', { name: email, exact: true }).click()
    await confirm('admin_test_account_mark', 'admin_test_account_mark_confirm')
    await expect(
      page.getByRole('button', { name: adminMessage('admin_test_account_unmark'), exact: true }),
    ).toBeVisible()
    expect(await flag()).toBe(true)
    await filter('admin_test_accounts_exclude')
    await expect(page.getByRole('link', { name: email, exact: true })).toHaveCount(0)
  } finally {
    await sql.end()
    await context.close()
  }
})

test('模拟登录横幅、退出与双重身份审计，真实结账及其他敏感操作被拒绝', async ({
  page,
  browser,
}) => {
  // CI（Nightly 11-28～11-30）实测 26.4–28.5 秒，已用掉默认 30 秒预算的 85% 以上（#391）
  test.slow()
  const admin = await makeAdmin(page)
  const context = await browser.newContext()
  const targetPage = await context.newPage()
  const sql = fixtureDb()
  try {
    await simulateClientIp(targetPage)
    await stubTurnstile(targetPage)
    const email = `impersonate-target-${randomUUID()}@example.com`
    await register(targetPage, email)
    const target = await actor(email)
    await page.goto(`/admin/users/${target.userId}`)
    await page.getByRole('button', { name: 'Impersonate user' }).click()
    await expect(page).toHaveURL(new RegExp(`/app/${target.slug}$`))
    const banner = page.getByRole('status', { name: 'Impersonation' })
    await expect(banner).toContainText(email, { timeout: 20_000 })
    await expect(banner).toContainText(admin.email)
    // 带共享缓存头的公开响应（分享页，含未登记类型的 404）里不能有会话内容：HTML 与序列化的加载数据都不含
    // 模拟双方的邮箱，横幅只在水合后经 private, no-store 的读取补上（模板 0.22.0 审查 r1 第 1 项）。
    const share = await page.request.get('/s/sample/sample_preview_token_00000000000000000000000')
    expect(share.headers()['cache-control']).toMatch(/^public, s-maxage=\d+$/)
    const shareHtml = await share.text()
    expect(shareHtml).not.toContain(email)
    expect(shareHtml).not.toContain(admin.email)
    // 本机登录标记被清掉（或存储不可用）时，直接整页打开公开页，水合后仍读到并显示模拟登录提示（审查 r2 第 5 项）
    await page.evaluate(() => localStorage.clear())
    for (const path of ['/s/sample/sample_preview_token_00000000000000000000000', '/pricing']) {
      await page.goto(path)
      const publicBanner = page.getByRole('status', { name: message('impersonation_label') })
      // 横幅水合后等浏览器空闲（最长 2 秒）才读一次，读失败按 2、5 秒退避重试：默认 5 秒的断言等不到重试
      await expect(publicBanner).toContainText(email, { timeout: 20_000 })
      await expect(publicBanner).toContainText(admin.email)
    }
    const result = await checkout(page, target.slug)
    expect(result.rejected).toBe(true)
    expect(result.message).toContain('Sensitive actions')
    const refundAndDeletion = await page.evaluate(
      async ({ slug, userId }) => {
        const refundSource = '/src/features/billing/refund.functions.ts'
        const deletionSource = '/src/features/deletion/deletion.functions.ts'
        const { requestCustomerRefund } = await import(refundSource)
        const { removeAccount } = await import(deletionSource)
        const messages: string[] = []
        for (const action of [
          () =>
            requestCustomerRefund({
              data: {
                slug,
                paymentId: crypto.randomUUID(),
                reason: 'Test',
                contactEmail: 'test@example.com',
              },
            }),
          () => removeAccount({ data: { accountUserId: userId } }),
        ]) {
          try {
            await action()
            messages.push('allowed')
          } catch (error) {
            messages.push(error instanceof Error ? error.message : String(error))
          }
        }
        return messages
      },
      { slug: target.slug, userId: target.userId },
    )
    expect(refundAndDeletion).toEqual([
      expect.stringContaining('Sensitive actions'),
      expect.stringContaining('Sensitive actions'),
    ])
    expect(
      (
        await page.request.post('/api/auth/change-password', {
          data: { currentPassword: 'correct-horse-battery', newPassword: 'different-password-123' },
        })
      ).status(),
    ).toBe(403)
    expect((await page.request.get('/admin/users')).status()).toBe(404)
    await page.goto('/account')
    // 横幅水合后等空闲（最长 2 秒）才读，读失败退避重试：默认 5 秒等不到
    await expect(banner).toBeVisible({ timeout: 20_000 })
    await banner.getByRole('button', { name: 'Stop impersonating' }).click()
    await expect(page).toHaveURL(/\/admin\/users\?offset=0$/)
    await expect(page.getByRole('status', { name: 'Impersonation' })).toHaveCount(0)
    const audit =
      await sql`select actor_user_id,action,meta from audit_log where target_id=${target.userId} and action like 'user.impersonation.%' order by created_at`
    expect(audit).toMatchObject([
      {
        actor_user_id: admin.userId,
        action: 'user.impersonation.started',
        meta: { userId: target.userId, actualAdminId: admin.userId },
      },
      {
        actor_user_id: admin.userId,
        action: 'user.impersonation.ended',
        meta: { userId: target.userId, actualAdminId: admin.userId },
      },
    ])
    expect(
      await sql`select id from purchase where workspace_id=${target.workspaceId}`,
    ).toHaveLength(0)
  } finally {
    await sql.end()
    await context.close()
  }
})

test('空间详情展示积分、重叠订阅，并恢复原 owner 的访问', async ({ page, browser }) => {
  // 两个浏览器上下文加夹具写入，审查实测 28.2 秒、本机负载下超过默认 30 秒预算
  test.slow()
  const admin = await makeAdmin(page)
  const context = await browser.newContext()
  const ownerPage = await context.newPage()
  const sql = fixtureDb()
  const db = actionDb()
  const workspaceId = randomUUID()
  const slug = `restore-${workspaceId}`
  try {
    await simulateClientIp(ownerPage)
    await stubTurnstile(ownerPage)
    const email = `restore-owner-${randomUUID()}@example.com`
    await register(ownerPage, email)
    const owner = await actor(email)
    await sql`insert into organization(id,name,slug) values(${workspaceId},'Recoverable workspace',${slug})`
    await sql`insert into member(id,organization_id,user_id,role) values(${randomUUID()},${workspaceId},${owner.userId},'owner')`
    await sql`insert into audit_log(id,actor_user_id,workspace_id,action,target_type,target_id,meta) values(${randomUUID()},${owner.userId},${workspaceId},'workspace.deleted','organization',${workspaceId},${sql.json({ originalOwnerUserIds: [owner.userId] })}::jsonb)`
    const planId = randomUUID()
    const priceId = randomUUID()
    await sql`insert into plan(id,key,name,type,credits,features,sort,active) values(${planId},${planId},'Overlap fixture','subscription',0,${sql.json({ ...DEFAULT_FREE_FEATURES })}::jsonb,123,false)`
    await sql`insert into plan_price(id,plan_id,provider,provider_price_id,interval,amount,currency,active) values(${priceId},${planId},'stripe',${priceId},'month',0,'usd',false)`
    for (const id of [randomUUID(), randomUUID()])
      await sql`insert into subscription(id,workspace_id,plan_id,plan_price_id,provider,provider_subscription_id,status,current_period_start,current_period_end,last_event_at) values(${id},${workspaceId},${planId},${priceId},'stripe',${id},'canceled',now(),now()+interval '1 day',now())`
    await grant(db, { workspaceId, source: 'admin', sourceRef: workspaceId, amount: 100 })
    const reserved = await hold(db, {
      workspaceId,
      userId: owner.userId,
      amount: 10,
      refType: 'ai_message',
      refId: randomUUID(),
    })
    const consumed = await hold(db, {
      workspaceId,
      userId: owner.userId,
      amount: 90,
      refType: 'ai_message',
      refId: randomUUID(),
    })
    await capture(db, {
      workspaceId,
      holdId: consumed.id,
      actualAmount: 100,
      overage: { maxRatio: 0, maxCredits: 0, dailyBudgetPerWorkspace: 0 },
    })
    await sql`update organization set deleted_at=now() where id=${workspaceId}`
    await sql`delete from member where organization_id=${workspaceId}`
    await ownerPage.goto(`/app/${slug}`)
    await expect(
      ownerPage.getByRole('heading', { name: message('app_workspace_not_found') }),
    ).toBeVisible()
    await page.goto('/admin/workspaces')
    await page.getByLabel('Search workspaces').fill(workspaceId)
    // DataTable 筛选下拉为 @saas/ui Select（add-ui-design-system 4.2）
    await chooseOption(page.getByRole('combobox', { name: 'Status', exact: true }), 'Deleted')
    await page.getByRole('button', { name: 'Apply', exact: true }).click()
    // 筛选结果加载前旧列表仍在，且可能含同名空间：按本用例的空间 id 定位行
    await expect(page).toHaveURL(/status=deleted/)
    await page
      .getByRole('link', { name: 'Recoverable workspace' })
      .and(page.locator(`a[href$="/admin/workspaces/${workspaceId}"]`))
      .click()
    await expect(page.locator('strong').filter({ hasText: 'Overlapping period' })).toHaveCount(2)
    // 数字后不许再接数字或千分位：「100」「1,000」不能满足「10」
    await expect(page.locator('dl')).toContainText(
      new RegExp(`${adminMessage('admin_held_credits')}10(?![\\d,])`),
    )
    await expect(page.locator('dl')).toContainText(
      new RegExp(`${adminMessage('admin_credit_debt')}10(?![\\d,])`),
    )
    await expect(page.getByRole('heading', { name: 'Credit batches' })).toBeVisible()
    await expect(page.getByRole('heading', { name: 'Recent credit ledger' })).toBeVisible()
    await page
      .getByRole('checkbox', { name: 'I confirm restoring this workspace', exact: true })
      .check()
    await page.getByRole('button', { name: 'Restore workspace' }).click()
    await expect(
      page.getByText('Workspace restored. Original owners can access it again.'),
    ).toBeVisible()
    await ownerPage.goto(`/app/${slug}`)
    await expect(ownerPage.getByTestId('workspace-name')).toHaveText('Recoverable workspace')
    const [audit] =
      await sql`select actor_user_id from audit_log where workspace_id=${workspaceId} and action='workspace.restored'`
    expect(audit?.actor_user_id).toBe(admin.userId)
    expect(reserved.amount).toBe(10)
  } finally {
    await db.$client.end()
    await sql.end()
    await context.close()
  }
})

test('不存在或非 UUID 的用户与空间详情返回 404，页框与返回入口保留', async ({ page }) => {
  await makeAdmin(page)
  const cases = [
    { path: '/admin/users', message: 'User not found.', back: 'Back to users' },
    { path: '/admin/workspaces', message: 'Workspace not found.', back: 'Back to workspaces' },
  ]
  for (const { path, message, back } of cases)
    for (const id of [randomUUID(), 'not-a-uuid']) {
      const response = await page.goto(`${path}/${id}`)
      expect(response?.status()).toBe(404)
      await expect(page.getByText(message, { exact: true })).toBeVisible()
      await expect(page.getByRole('link', { name: back })).toBeVisible()
      // 404 时标签页标题仍是后台详情页原来的标题
      await expect(page).toHaveTitle('Admin')
    }
})

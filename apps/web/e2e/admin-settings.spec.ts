import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import {
  adminMessage,
  fixtureDb,
  grantStepUp,
  hydrated,
  register,
  simulateClientIp,
} from './fixtures.ts'
import { stubTurnstile } from './turnstile.ts'

test('runtime settings are hidden from non-admins', async ({ page }) => {
  await page.goto('/admin/settings')
  await expect(page.getByRole('heading', { name: 'Runtime settings' })).toHaveCount(0)
})

test('admin saves runtime settings, audits changes and displays a plain text announcement', async ({
  page,
}) => {
  const sql = fixtureDb()
  const email = `admin-settings-${randomUUID()}@example.com`
  const announcement = `Maintenance ${randomUUID()} <b>plain text</b>`
  let original:
    | { signup: boolean; announcement: string; blacklist: string; perNetwork: string }
    | undefined
  // 被改动的设置行；用例中途失败（含超时）时按原行直接写回数据库，避免关闭注册污染后续所有注册场景
  const keys = [
    'auth.signupEnabled',
    'site.announcement',
    'billing.signupBonusDomainBlacklist',
    'billing.signupBonusPerNetwork',
  ]
  const originalRows = await sql`select key,value from setting where key in ${sql(keys)}`
  try {
    await simulateClientIp(page)
    await stubTurnstile(page)
    await register(page, email)
    const [account] = await sql`select id from "user" where email=${email}`
    if (!account) throw new Error('Missing account fixture')
    await sql`update "user" set role='admin' where id=${account.id}`
    await grantStepUp(sql, account.id)
    await page.goto('/admin/settings')
    await hydrated(page)
    await expect(page.getByRole('heading', { name: 'Runtime settings' })).toBeVisible()
    const form = page.getByRole('form', { name: 'Runtime settings' })
    original = {
      signup: await form
        .getByRole('checkbox', { name: 'Registration enabled', exact: true })
        .isChecked(),
      announcement: await form.getByLabel('Site announcement').inputValue(),
      blacklist: await form.getByLabel('Disposable email domains').inputValue(),
      perNetwork: await form
        .getByLabel(adminMessage('admin_signup_bonus_per_network'))
        .inputValue(),
    }
    await form.getByLabel('Site announcement').fill(announcement)
    await form.getByLabel('Disposable email domains').fill('Mailinator.com\ntemp-mail.test')
    // 留空表示不限
    await form.getByLabel(adminMessage('admin_signup_bonus_per_network')).fill('')
    await form.getByRole('checkbox', { name: 'Registration enabled', exact: true }).uncheck()
    await form.getByRole('button', { name: 'Save settings' }).click()
    await expect(page.getByRole('status').filter({ hasText: 'Saved.' })).toBeVisible()
    await expect(page.getByRole('status', { name: 'Site announcement' })).toHaveText(announcement)
    expect(await sql`select value from setting where key='auth.signupEnabled'`).toEqual([
      { value: false },
    ])
    expect(await sql`select value from setting where key='billing.signupBonusPerNetwork'`).toEqual([
      { value: null },
    ])
    const audits =
      await sql`select meta from audit_log where action='setting.updated' and actor_user_id=${account.id} and target_id='auth.signupEnabled'`
    expect(audits).toEqual([
      {
        meta: {
          key: 'auth.signupEnabled',
          oldValue: original.signup,
          newValue: false,
          changes: { oldValue: original.signup, newValue: false },
        },
      },
    ])
    await page.goto('/login')
    const banner = page.getByRole('status', { name: 'Site announcement' })
    await expect(banner).toHaveText(announcement)
    await expect(banner.locator('b')).toHaveCount(0)
  } finally {
    await sql`delete from setting where key in ${sql(keys)}`
    for (const row of originalRows)
      await sql`insert into setting (id,key,value) values (${randomUUID()},${row.key},${sql.json(row.value)})`
    // 再从同一后台入口保存一次，同时失效 KV，避免缓存中的旧值污染后续认证场景；
    // 这一步失败时数据库已恢复，KV 最多 60 秒后过期。
    if (original) {
      await page.goto('/admin/settings')
      await hydrated(page)
      const form = page.getByRole('form', { name: 'Runtime settings' })
      await form
        .getByRole('checkbox', { name: 'Registration enabled', exact: true })
        .setChecked(original.signup)
      await form.getByLabel('Site announcement').fill(original.announcement)
      await form.getByLabel('Disposable email domains').fill(original.blacklist)
      await form
        .getByLabel(adminMessage('admin_signup_bonus_per_network'))
        .fill(original.perNetwork)
      await form.getByRole('button', { name: 'Save settings' }).click()
      await expect(page.getByRole('status').filter({ hasText: 'Saved.' })).toBeVisible()
    }
    await sql.end()
  }
})

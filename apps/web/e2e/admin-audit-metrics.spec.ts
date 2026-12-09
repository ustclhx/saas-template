import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'
import { loadEnv } from 'vite'
import { adminMessage, fixtureDb, register, simulateClientIp } from './fixtures.ts'
import { stubTurnstile } from './turnstile.ts'

test('管理员查询审计分页', async ({ page }) => {
  // CI（Nightly 11-22～11-30）实测 18.6–24.3 秒，最高超过默认 30 秒预算的 80%（#391）
  test.slow()
  const sql = fixtureDb()
  const require = createRequire(new URL('../../../packages/db/package.json', import.meta.url))
  const local = loadEnv('worktree', fileURLToPath(new URL('../../../', import.meta.url)), '')
  const migrator = (require('postgres') as (url: string) => typeof sql)(
    local.MIGRATION_DATABASE_URL ?? '',
  )
  const email = `audit-metrics-${randomUUID()}@example.com`
  const action = `test.page.${randomUUID()}`
  try {
    await simulateClientIp(page)
    await stubTurnstile(page)
    await register(page, email)
    const [account] = await sql`select id from "user" where email=${email}`
    if (!account) throw new Error('Missing admin fixture')
    await sql`update "user" set role='admin' where id=${account.id}`
    for (let i = 0; i < 51; i++)
      await sql`insert into audit_log (id,actor_user_id,workspace_id,action,created_at) values (${randomUUID()},${account.id},${account.id},${action},${new Date(Date.parse('2003-01-01T00:00:00Z') + i * 1000).toISOString()})`
    await page.goto(
      `/admin/audit?actor=${account.id}&workspaceId=${account.id}&action=${action}&from=2003-01-01&to=2003-01-01`,
    )
    await expect(page.getByRole('heading', { name: adminMessage('admin_audit_log') })).toBeVisible()
    const audit = page.getByRole('table', { name: adminMessage('admin_audit_log') })
    await expect(audit.locator('tbody tr')).toHaveCount(50)
    await page.getByRole('button', { name: 'Next', exact: true }).click()
    await expect(audit.locator('tbody tr')).toHaveCount(1)
    await expect(page).toHaveURL(/offset=50/)
  } finally {
    await migrator`delete from audit_log where action=${action}`
    await migrator.end()
    await sql.end()
  }
})

test('非管理员无法打开审计页和旧指标页', async ({ page }) => {
  for (const path of ['/admin/audit', '/admin/metrics']) {
    await page.goto(path)
    await expect(
      page.getByRole('heading', {
        name: path.endsWith('audit')
          ? adminMessage('admin_audit_log')
          : adminMessage('admin_overview'),
      }),
    ).toHaveCount(0)
  }
})

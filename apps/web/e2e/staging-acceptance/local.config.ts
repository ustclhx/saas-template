// e2e-target: local-only
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { defineConfig } from '@playwright/test'
import { loadEnv } from 'vite'
import { paymentKeys } from '../../../../scripts/local-payment-env.mjs'
import { refuseRemote } from '../local-only.ts'
import { readLocalAdminCredentials } from './local-admin.ts'
import base from './playwright.config.ts'

// 只有显式选择这份配置才能产生本地账号/种子，不允许读取或覆盖 staging 连接。
// STAGING_ACCEPTANCE_LOCAL 为 1 时，STAGING_URL 是本配置写入的本机地址（Playwright 子进程会再加载一次）。
refuseRemote('Local acceptance', [
  'PRODUCTION_URL',
  ...(process.env.STAGING_ACCEPTANCE_LOCAL === '1' ? [] : ['STAGING_URL', 'NEON_READONLY_URL']),
])
const env = loadEnv('worktree', fileURLToPath(new URL('../../../../', import.meta.url)), '')
const db = new URL(env.DATABASE_URL ?? 'http://missing')
if (!['localhost', '127.0.0.1'].includes(db.hostname) || !db.pathname.startsWith('/saas_wt_'))
  throw new Error('Local acceptance requires an isolated worktree database')
db.username = 'readonly'
db.password = 'readonly'
process.env.STAGING_ACCEPTANCE_LOCAL = '1'
process.env.STAGING_URL = `http://localhost:${env.WEB_PORT ?? 3000}`
process.env.NEON_READONLY_URL = db.toString()
process.env.STAGING_ACCEPTANCE_RUN_ID ??= `local-${Date.now()}`
const localAdmin = readLocalAdminCredentials()
if (localAdmin) {
  process.env.STAGING_ADMIN_EMAIL = localAdmin.email
  process.env.STAGING_ADMIN_PASSWORD = localAdmin.password
}
for (const account of ['ADMIN', 'USER', 'TEST_USER']) {
  process.env[`STAGING_${account}_EMAIL`] ??=
    `acceptance-${account.toLowerCase()}-${process.env.STAGING_ACCEPTANCE_RUN_ID}@example.com`
  process.env[`STAGING_${account}_PASSWORD`] ??= randomBytes(24).toString('hex')
}
export default defineConfig({
  ...base,
  globalSetup: './local-setup.ts',
  use: { ...base.use, baseURL: process.env.STAGING_URL },
  webServer: {
    cwd: fileURLToPath(new URL('../../', import.meta.url)),
    command:
      'pnpm exec vite dev --config e2e/staging-acceptance/local.vite.ts > ../../test-results/staging-acceptance-local.log 2>&1',
    url: `${process.env.STAGING_URL}/api/health`,
    reuseExistingServer: false,
    timeout: 120_000,
    env: Object.fromEntries(paymentKeys.map((key) => [key, ''])),
  },
})

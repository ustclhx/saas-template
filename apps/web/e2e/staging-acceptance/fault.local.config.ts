// e2e-target: local-only
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { parseEnv } from 'node:util'
import { defineConfig } from '@playwright/test'
import { paymentKeys } from '../../../../scripts/local-payment-env.mjs'
import { refuseRemote } from '../local-only.ts'
import { readLocalAdminCredentials } from './local-admin.ts'

// 在导入证据 helper 前设置本地标记；不加载根 dotenv 或远程验收凭据。
// STAGING_ACCEPTANCE_LOCAL 为 1 时，STAGING_URL 是本配置写入的本机地址，下面再核对端口。
refuseRemote('Local fault acceptance', [
  'PRODUCTION_URL',
  ...(process.env.STAGING_ACCEPTANCE_LOCAL === '1' ? [] : ['STAGING_URL', 'NEON_READONLY_URL']),
])
const worktree = parseEnv(
  readFileSync(new URL('../../../../.env.worktree', import.meta.url), 'utf8'),
)
const database = new URL(worktree.DATABASE_URL ?? 'http://missing')
if (
  !['localhost', '127.0.0.1', '[::1]'].includes(database.hostname) ||
  !/^\/saas_wt_[a-zA-Z0-9_-]+$/.test(database.pathname)
)
  throw new Error('Local fault acceptance requires an isolated loopback worktree database')
const origin = `http://localhost:${worktree.WEB_PORT ?? '3000'}`
if (process.env.STAGING_URL && process.env.STAGING_URL !== origin)
  throw new Error('Local fault target must match this worktree port')
if (process.env.NEON_READONLY_URL) {
  const supplied = new URL(process.env.NEON_READONLY_URL)
  if (
    supplied.hostname !== database.hostname ||
    supplied.port !== database.port ||
    supplied.pathname !== database.pathname
  )
    throw new Error('Local fault database must match this worktree')
}
process.env.STAGING_ACCEPTANCE_LOCAL = '1'
process.env.STAGING_URL = origin
database.username = 'readonly'
database.password = 'readonly'
process.env.NEON_READONLY_URL = database.toString()
process.env.STAGING_ACCEPTANCE_RUN_ID ??= `local-fault-${new Date().toISOString().slice(0, 10)}`
const version = execFileSync('git', ['rev-parse', 'HEAD'], {
  encoding: 'utf8',
  cwd: new URL('../../../../', import.meta.url),
  stdio: ['ignore', 'pipe', 'ignore'],
}).trim()
process.env.STAGING_FAULT_EXPECTED_SHA = version
process.env.APP_VERSION = version
const rootPath = () => fileURLToPath(new URL('../../../../', import.meta.url))
const credentials = readLocalAdminCredentials()
process.env.STAGING_ADMIN_EMAIL =
  credentials?.email ??
  process.env.STAGING_ADMIN_EMAIL ??
  `local-fault-admin-${process.env.STAGING_ACCEPTANCE_RUN_ID}@example.com`
process.env.STAGING_ADMIN_PASSWORD =
  credentials?.password ??
  process.env.STAGING_ADMIN_PASSWORD ??
  createHash('sha256')
    .update(`local-only:${rootPath()}:${process.env.STAGING_ACCEPTANCE_RUN_ID}`)
    .digest('hex')
// 8.2 本地入口的普通验收用户：随机 @example.com 与仅本地有效的派生密码，只驻留进程环境。
process.env.STAGING_USER_EMAIL ??= `local-fault-user-${process.env.STAGING_ACCEPTANCE_RUN_ID}@example.com`
process.env.STAGING_USER_PASSWORD ??= createHash('sha256')
  .update(`local-only-user:${rootPath()}:${process.env.STAGING_ACCEPTANCE_RUN_ID}`)
  .digest('hex')
const externalKeys = [
  ...paymentKeys,
  'SENTRY_DSN',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GOOGLE_API_KEY',
  'DEEPSEEK_API_KEY',
  'AI_GATEWAY_TOKEN',
  'AI_GATEWAY_ACCOUNT_ID',
  'AI_GATEWAY_ID',
  'FAL_KEY',
  'RESEND_API_KEY',
]
for (const key of externalKeys) process.env[key] = ''
const { default: base } = await import('./fault.config.ts')
export default defineConfig({
  ...base,
  globalSetup: './fault-local-setup.ts',
  // 本地无人工操作：单步操作 30 秒内无响应即失败并给出定位，不等到整套超时。
  use: { ...base.use, baseURL: origin, headless: true, actionTimeout: 30_000 },
  webServer: {
    cwd: fileURLToPath(new URL('../../', import.meta.url)),
    command: 'pnpm exec vite dev --config e2e/staging-acceptance/fault.local.vite.ts',
    url: `${origin}/api/health`,
    reuseExistingServer: false,
    timeout: 120_000,
    env: {
      ...Object.fromEntries(externalKeys.map((key) => [key, ''])),
      APP_VERSION: version,
      APP_URL: origin,
      SENTRY_ENVIRONMENT: 'staging',
      AI_FAULT_INJECTION: 'enabled',
    },
  },
})

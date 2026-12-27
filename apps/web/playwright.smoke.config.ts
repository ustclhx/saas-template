// e2e-target: local-only
import { defineConfig } from '@playwright/test'
import { refuseRemote } from './e2e/local-only.ts'
import { logTo, serverLogPath } from './e2e/server-log.ts'
import base from './playwright.config.ts'

refuseRemote('Smoke e2e')
if (process.env.E2E_REAL_TURNSTILE === '1' || process.env.CLOUDFLARE_ENV)
  throw new Error('Smoke e2e only supports the isolated local server and Turnstile stub')

export default defineConfig({
  ...base,
  testMatch: 'smoke.spec.ts',
  testIgnore: '**/staging/**',
  globalSetup: './e2e/smoke-setup.ts',
  // 停用冒烟套餐，免得它留在本地 worktree 库里出现在定价页（CI 的 saas_ci_e2e 为一次性库）
  globalTeardown: './e2e/smoke-teardown.ts',
  timeout: 60_000,
  globalTimeout: 240_000,
  reporter: [['list'], ['html', { open: 'never' }]],
  use: { ...base.use, trace: 'off', video: 'off', screenshot: 'off', serviceWorkers: 'block' },
  webServer: {
    ...(Array.isArray(base.webServer) ? base.webServer[0] : base.webServer),
    command: logTo('pnpm exec vite dev --config e2e/smoke.vite.ts', serverLogPath('e2e-smoke')),
    env: {
      ...(Array.isArray(base.webServer) ? base.webServer[0]?.env : base.webServer?.env),
      WRANGLER_SEND_METRICS: 'false',
      // 与 production 一致：不开启组件预览页，smoke.spec 断言 /dev/ui 返回 404
      UI_PREVIEW: 'false',
    },
    reuseExistingServer: false,
  },
})

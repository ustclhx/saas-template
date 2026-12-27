// e2e-target: local-only
import { defineConfig } from '@playwright/test'
import { refuseRemote } from './e2e/local-only.ts'
import { logTo, serverLogPath } from './e2e/server-log.ts'
import base from './playwright.config.ts'

// 两步验证登录的 e2e：用 e2e/two-factor/vite.ts 启动打开了 auth.twoFactor 的 dev 服务器。只在本地运行。
refuseRemote('Two-factor e2e')

export default defineConfig({
  ...base,
  testMatch: 'two-factor.spec.ts',
  testIgnore: ['**/staging/**', '**/production/**'],
  // 每个用例都要注册、开启两步验证并多次整页登录，冷启动的 dev 服务器上会超过默认的 30 秒
  timeout: 150_000,
  webServer: {
    ...(Array.isArray(base.webServer) ? base.webServer[0] : base.webServer),
    command: logTo(
      'pnpm exec vite dev --config e2e/two-factor/vite.ts',
      serverLogPath('two-factor-e2e'),
    ),
    reuseExistingServer: false,
  },
})

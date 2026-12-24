import { defineConfig } from '@playwright/test'
import { logTo, serverLogPath } from './e2e/server-log.ts'
import base from './playwright.config.ts'

// 带令牌的地址不进第三方统计的 e2e（docs/analytics.md「带令牌的地址」）：用 e2e/token-address/vite.ts 启动填了
// Cloudflare 统计令牌与 Clarity 项目的 dev 服务器，并启用 Plausible。统计主机全部由用例拦截，不向真实服务上报。只在本地运行。
if (process.env.STAGING_URL || process.env.PRODUCTION_URL)
  throw new Error('Token address e2e only supports the isolated local server')

const server = Array.isArray(base.webServer) ? base.webServer[0] : base.webServer

export default defineConfig({
  ...base,
  testMatch: 'token-address.spec.ts',
  testIgnore: ['**/staging/**', '**/production/**'],
  // 冷启动的 dev 服务器首次编译页面较慢，每个用例要整页打开多次
  timeout: 150_000,
  webServer: {
    ...server,
    command: logTo(
      'pnpm exec vite dev --config e2e/token-address/vite.ts',
      serverLogPath('token-address-e2e'),
    ),
    env: {
      ...server?.env,
      PLAUSIBLE_DOMAIN: 'token-address-e2e',
      PLAUSIBLE_HOST: 'https://plausible.example',
    },
    reuseExistingServer: false,
  },
})

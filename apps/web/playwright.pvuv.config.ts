import { defineConfig } from '@playwright/test'
import base from './playwright.config.ts'

// pvuv 敏感地址的 e2e（add-growth-autoprovision 决策 7）：开发服务器启用 PVUV_SITE，
// 拦截 f.js 与上报地址，不向真实服务上报。只在本地运行：f.js 在测试时从 www.pvuv.ai 只读下载。
if (process.env.STAGING_URL || process.env.PRODUCTION_URL)
  throw new Error('pvuv e2e only supports the local dev server')

const server = Array.isArray(base.webServer) ? base.webServer[0] : base.webServer

export default defineConfig({
  ...base,
  testIgnore: [],
  testMatch: 'pvuv.spec.ts',
  webServer: {
    ...server,
    command: server?.command ?? 'pnpm dev',
    env: { ...server?.env, PVUV_SITE: 'site_e2e' },
  },
})

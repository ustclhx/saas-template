// e2e-target: staging-only
import { defineConfig } from '@playwright/test'
import base from './playwright.config.ts'

// 显式故障入口；默认 e2e、smoke 和普通 acceptance 配置均不收集它。
// 人工值守时有头运行；无人值守（STAGING_ACCEPTANCE_UNATTENDED=1）可无头，密码登录不需要人操作浏览器。
export default defineConfig({
  ...base,
  timeout: 90 * 60_000,
  workers: 1,
  retries: 0,
  use: { ...base.use, headless: process.env.STAGING_ACCEPTANCE_UNATTENDED === '1' },
  projects: [{ name: 'fault-acceptance', testMatch: 'fault.spec.ts' }],
})

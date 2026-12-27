// e2e-target: staging-only
import { defineConfig } from '@playwright/test'
import base from './playwright.config.ts'

// 8.2 真实生成独立入口（Replicate / kie 图片与视频）；默认 e2e、smoke 与普通 acceptance 不收集。
export default defineConfig({
  ...base,
  timeout: 60 * 60_000,
  workers: 1,
  retries: 0,
  use: { ...base.use, headless: process.env.STAGING_ACCEPTANCE_UNATTENDED === '1' },
  projects: [{ name: 'provider-media', testMatch: 'provider-media.spec.ts' }],
})

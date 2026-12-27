// e2e-target: staging-only
import { defineConfig } from '@playwright/test'
import base from './playwright.config.ts'

// add-media-studio 10.3 独立入口（真实图片与视频生成、发布、公开媒体、举报与后台审核）；
// 默认 e2e、smoke 与普通 acceptance 不收集。无人值守（STAGING_ACCEPTANCE_UNATTENDED=1）时无头运行。
export default defineConfig({
  ...base,
  timeout: 60 * 60_000,
  workers: 1,
  retries: 0,
  use: { ...base.use, headless: process.env.STAGING_ACCEPTANCE_UNATTENDED === '1' },
  projects: [{ name: 'studio', testMatch: 'studio.spec.ts' }],
})

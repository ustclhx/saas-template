import { defineConfig } from '@playwright/test'
import base from './playwright.config.ts'

// 触屏验收截图（add-ui-touch-targets 决策 8）：只在本地按需运行，产出供设计师评审的截图。
// 默认配置忽略该用例，Nightly 的完整 e2e 与 PR 的冒烟都不会带上它，不增加 CI 时间。
//   pnpm --filter @saas/web exec playwright test -c playwright.touch-targets.config.ts
if (process.env.STAGING_URL || process.env.PRODUCTION_URL)
  throw new Error('Touch target screenshots only support the isolated local server')

export default defineConfig({
  ...base,
  testMatch: ['touch-targets.spec.ts', 'touch-pages.spec.ts', 'touch-hit.spec.ts'],
  testIgnore: ['**/staging/**', '**/production/**'],
  // 价格目录夹具之外再停用冒烟套餐，定价页截图不受本地跑过的冒烟影响
  globalSetup: './e2e/touch-targets-setup.ts',
})

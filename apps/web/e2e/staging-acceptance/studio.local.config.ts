// e2e-target: local-only
import { defineConfig } from '@playwright/test'

// 本地假 fal 上游（签名回调、R2 转存与结算）覆盖 10.3 中可本地验证的部分；cf-cache-status 本地不可得，只记录。
// 每次运行默认使用新的 run ID 与普通用户，避免复用当日已完成阶段的证据；需要验证重跑时显式传入同一 run ID 与用户凭据。
process.env.STAGING_ACCEPTANCE_RUN_ID ??= `local-studio-${Date.now().toString(36)}`
const { default: base } = await import('./fault.local.config.ts')
export default defineConfig({
  ...base,
  timeout: 15 * 60_000,
  projects: [{ name: 'studio-local', testMatch: 'studio.spec.ts' }],
})

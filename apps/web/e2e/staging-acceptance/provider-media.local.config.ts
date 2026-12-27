// e2e-target: local-only
import { defineConfig } from '@playwright/test'
import base from './fault.local.config.ts'

// 本地假 Replicate / kie 上游覆盖 8.2 流程（真实格式签名回调、R2 转存与结算），不调用真实服务商。
export default defineConfig({
  ...base,
  timeout: 10 * 60_000,
  projects: [{ name: 'provider-media-local', testMatch: 'provider-media.spec.ts' }],
})

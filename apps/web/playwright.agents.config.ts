// e2e-target: local-only
import { defineConfig } from '@playwright/test'
import { refuseRemote } from './e2e/local-only.ts'
import { logTo, serverLogPath } from './e2e/server-log.ts'
import base from './playwright.config.ts'

const webServer = Array.isArray(base.webServer) ? base.webServer[0] : base.webServer
refuseRemote('Agents e2e')
if (!webServer) throw new Error('Agents e2e only supports the isolated local server')

export default defineConfig({
  ...base,
  testMatch: /agents(-lifecycle|-balance|-access)?\.spec\.ts$/,
  testIgnore: [],
  webServer: {
    ...webServer,
    // 本地 Worker 的结构化日志用于断言，夜间失败时随 test-results 一起上传。
    command: logTo('pnpm exec vite dev --config e2e/agents/vite.ts', serverLogPath('agents-e2e')),
    reuseExistingServer: false,
    // 全新 worktree 需要首次编译插件、生成文案并启动 workerd。
    timeout: 240_000,
  },
})

// e2e-target: local-only
import { defineConfig } from '@playwright/test'
import { refuseRemote } from './e2e/local-only.ts'
import { logTo, serverLogPath } from './e2e/server-log.ts'
import base from './playwright.config.ts'

refuseRemote('Disconnect e2e')

export default defineConfig({
  ...base,
  testMatch: 'ai-chat-disconnect.spec.ts',
  testIgnore: '**/staging/**',
  webServer: {
    ...(Array.isArray(base.webServer) ? base.webServer[0] : base.webServer),
    command: logTo(
      'pnpm exec vite dev --config e2e/ai-chat-disconnect.vite.ts',
      serverLogPath('chat-disconnect-e2e'),
    ),
    reuseExistingServer: false,
  },
})

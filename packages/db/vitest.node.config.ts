import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'
import { resolveTestDatabase } from './test-database.ts'

const { appUrl, migratorUrl: migrationUrl } =
  resolveTestDatabase('@saas/db node', { required: true }) ?? {}
if (!appUrl || !migrationUrl) throw new Error('Node DB tests require both database URLs')
process.env.NODE_DB_TEST_URL = appUrl
process.env.CREDITS_TEST_DATABASE_URL = appUrl
process.env.MIGRATION_DATABASE_URL = migrationUrl

// 与下方 test/*.test.ts 的收集范围一致，只替换共享测试的连接输入。
const sharedTestDir = fileURLToPath(new URL('./test', import.meta.url))
const fixturePath = fileURLToPath(new URL('./test/node/env.ts', import.meta.url))
export default defineConfig({
  plugins: [
    {
      name: 'node-db-test-input',
      enforce: 'pre',
      transform(code, id) {
        if (dirname(id) !== sharedTestDir || !id.endsWith('.test.ts')) return
        return code.replace(
          "import { env } from 'cloudflare:workers'",
          `import { env } from '${fixturePath}'`,
        )
      },
    },
  ],
  test: {
    environment: 'node',
    include: ['test/*.test.ts', 'test/node/*.test.ts', '../credits/test/*.test.ts'],
    globalSetup: ['./test/global-setup.ts'],
    setupFiles: ['./test/node/setup.ts'],
    fileParallelism: false,
  },
})

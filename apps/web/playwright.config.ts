// e2e-target: remote
import { fileURLToPath } from 'node:url'
import { defineConfig, devices } from '@playwright/test'
import { loadEnv } from 'vite'
import { paymentKeys } from '../../scripts/local-payment-env.mjs'
import { refuseProductionAsStaging } from './e2e/refuse-production.ts'
import { logTo, serverLogPath } from './e2e/server-log.ts'

// 认证页面的 e2e（tasks.md 7.2）：在本地 `vite dev`（web）上运行；默认注册无需邮件消费者，
// 端口取自 Orca worktree 的 .env.worktree（docs/09-parallel-plan.md §2），不存在时用默认端口。
// 离线 suite 使用独立 dev 子进程并清空支付绑定，避免读取根 dotenv 真值或复用旧 Worker。
// dev 服务器用 e2e/local.vite.ts，在 Worker 内拦截 Turnstile siteverify（e2e/siteverify-fixture.ts），
// 设 E2E_REAL_TURNSTILE=1 时连真实服务；输出日志默认写在本 checkout（e2e/server-log.ts）。
// 测试结束后只停止 Playwright 自己启动的进程。

// 线上用例会真实注册和注销：地址填错时先停下
refuseProductionAsStaging('E2e')

const repoRoot = fileURLToPath(new URL('../../', import.meta.url))
const worktreeEnv = loadEnv('worktree', repoRoot, '')
const webPort = Number(worktreeEnv.WEB_PORT ?? 3000)
const stagingURL = process.env.STAGING_URL
// 生产只读冒烟（add-cloud-production-neon 3.2）：只访问页面与健康接口，不注册、不支付、不写库
const productionURL = process.env.PRODUCTION_URL
const remoteURL = stagingURL || productionURL

export default defineConfig({
  testDir: './e2e',
  testIgnore: [
    /\/e2e\/staging-acceptance\//,
    // 只忽略 CI 本地冒烟（由 playwright.smoke.config.ts 运行），不能误伤 e2e/staging/smoke.spec.ts。
    /\/e2e\/smoke\.spec\.ts$/,
    // 线上目录由下面各自的 project 收集，那里的 testIgnore 会替换这一份
    '**/staging/**',
    '**/production/**',
    // 需要会中途断开的开发服务器，由 playwright.disconnect.config.ts 运行
    '**/ai-chat-disconnect.spec.ts',
    // 需要 e2e/subject-chat/vite.ts 的 dev 服务器，由 playwright.subject-chat.config.ts 运行
    '**/subject-chat.spec.ts',
    // 需要打开 auth.twoFactor 的 dev 服务器，由 playwright.two-factor.config.ts 运行
    '**/two-factor.spec.ts',
    // 测试模型由 playwright.agents.config.ts 的独立 Vite 配置注入。
    '**/agents.spec.ts',
    '**/agents-lifecycle.spec.ts',
    '**/agents-balance.spec.ts',
    '**/agents-access.spec.ts',
    // 需要填了 Cloudflare 统计令牌的 dev 服务器，由 playwright.token-address.config.ts 运行
    '**/token-address.spec.ts',
    // 触屏验收截图只按需运行，由 playwright.touch-targets.config.ts 运行。
    '**/touch-targets.spec.ts',
    // 需要启用 pvuv 的开发服务器，由 playwright.pvuv.config.ts 运行
    '**/pvuv.spec.ts',
    '**/touch-pages.spec.ts',
  ],
  // 认证入口按 IP 限流（RL_AUTH 每分钟 10 次），串行执行避免并发请求触发 429
  workers: 1,
  fullyParallel: false,
  forbidOnly: Boolean(process.env.CI),
  reporter: process.env.CI ? 'github' : 'list',
  use: {
    baseURL: remoteURL || `http://localhost:${webPort}`,
    trace: 'retain-on-failure',
  },
  projects: stagingURL
    ? [
        {
          name: 'staging',
          testDir: './e2e/staging',
          testIgnore: [],
          use: { ...devices['Desktop Chrome'] },
        },
      ]
    : productionURL
      ? [
          {
            name: 'production',
            testDir: './e2e/production',
            testIgnore: [],
            use: { ...devices['Desktop Chrome'] },
          },
        ]
      : [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  ...(!remoteURL && {
    // 用例前写入价格目录夹具，避免开发服务器缓存空目录（e2e/catalog-setup.ts）
    globalSetup: './e2e/catalog-setup.ts',
    webServer: [
      {
        // 保持默认的本地状态持久化：夹具经 wrangler --persist-to 写入的素材和缓存要被开发服务器读到（e2e/local-cache.ts）。
        command: logTo('pnpm exec vite dev --config e2e/local.vite.ts', serverLogPath()),
        url: `http://localhost:${webPort}/api/health`,
        reuseExistingServer: false,
        env: Object.fromEntries(paymentKeys.map((key) => [key, ''])),
        timeout: 120_000,
      },
    ],
  }),
})

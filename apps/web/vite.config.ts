import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { cloudflare } from '@cloudflare/vite-plugin'
import { defineConfig, loadEnv } from 'vite'
import { syncLocalPaymentEnv } from '../../scripts/local-payment-env.mjs'
import templateConfig from '../../template.config.ts'
import { resolveAppVersion } from './scripts/app-version.ts'
import { marketingPerformanceOptions } from './scripts/client-template-config.ts'
import { demoWorkerConfig, localDemoUrl, webOutput } from './scripts/local-demo-build.mjs'
import { ogImages } from './scripts/og-images.ts'
import { assertNoOldProjectGate } from './scripts/old-project-gate.ts'
import { demoDevVars, prerenderEnvFallback } from './scripts/prerender-env.ts'
import { pricingSnapshotPlugin } from './scripts/pricing-snapshot.ts'
import { sitePlugins } from './scripts/vite-shared.ts'

const repoRoot = fileURLToPath(new URL('../../', import.meta.url))
// 本地演示（pnpm dev:demo、pnpm preview:demo）：不接数据库，不读环境文件（local-demo-isolate.mjs），产物写到单独的目录
const demoUrl = localDemoUrl()
const output = webOutput('cloudflare')
const performanceOptionsFile = fileURLToPath(
  new URL(`./${output}/.build/marketing-performance.json`, import.meta.url),
)
const appVersion = resolveAppVersion()

// 部署流水线先运行 `pnpm deploy:resources` 写出已填好资源 ID 的 wrangler.deploy.json，
// 再经此变量让 Cloudflare 插件读取它（add-deploy-autoprovision 决策 4）；相对路径按 apps/web 解析。
// 未设置时沿用插件默认查找的 wrangler.jsonc，本地开发与 CI 构建不变。
const deployConfigPath = process.env.WRANGLER_DEPLOY_CONFIG
  ? resolve(fileURLToPath(new URL('./', import.meta.url)), process.env.WRANGLER_DEPLOY_CONFIG)
  : undefined

// Orca worktree 的端口写在仓库根目录的 .env.worktree（docs/09-parallel-plan.md §2）；
// 文件不存在时（主 checkout）使用默认端口。
const worktreeEnv = loadEnv('worktree', repoRoot, '')
const port = Number(worktreeEnv.WEB_PORT ?? 3000)
const inspectorPort = Number(worktreeEnv.WEB_INSPECTOR_PORT ?? 9229)

// Hyperdrive 本地连接：wrangler 优先读取这两个环境变量，其次是 wrangler.jsonc 中的 localConnectionString。
for (const binding of ['HYPERDRIVE', 'HYPERDRIVE_CACHED']) {
  const name = `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${binding}`
  const value = worktreeEnv[name]
  if (value && !process.env[name]) process.env[name] = value
}

export default defineConfig(({ command, isPreview }) => {
  if (command === 'build') assertNoOldProjectGate()
  // 本地 dev 时把根目录 .env.local 的五项测试支付配置同步到 .dev.vars 管理区块（#26）
  if (command === 'serve' && !demoUrl) syncLocalPaymentEnv(new URL('./', import.meta.url))
  return {
    build: {
      outDir: output,
      sourcemap: 'hidden',
      // 关闭模块预加载：首屏 HTML 会带上全部路由 chunk 的 modulepreload，与阻塞首绘的样式表争抢带宽，
      // 首绘与 LCP 被推迟；水合所需的模块仍由入口的 import 链加载。
      modulePreload: false,
    },
    server: { port, strictPort: true },
    preview: { port, strictPort: true },
    define: {
      __APP_VERSION__: JSON.stringify(appVersion),
      __LOCAL_DEMO__: JSON.stringify(demoUrl ?? false),
    },
    plugins: [
      ogImages(),
      // SSR 由 workerd 执行：Cloudflare 插件接管 Vite 的 ssr 环境
      cloudflare({
        viteEnvironment: { name: 'ssr' },
        ...(deployConfigPath ? { configPath: deployConfigPath } : {}),
        // Workers AI 无本地模拟；开发与预览禁用远程绑定，避免启动时要求登录或真实推理。
        remoteBindings: false,
        // 调试端口只给本地 dev：构建预渲染与 vite preview 用不上，固定端口被别的进程占用时页面会返回 500、构建失败
        inspectorPort: command === 'serve' && !isPreview && !demoUrl ? inspectorPort : false,
        // 限流计数在独立 Worker 里：开发、预览与预渲染时一起起，构建时写出 dist/limiter
        auxiliaryWorkers: [
          { configPath: './wrangler.limiter.jsonc', viteEnvironment: { name: 'limiter' } },
        ],
        config: (config) => {
          // 开发服务器只跑主 Worker：源码模块与 public/ 里的文件由 Vite 直接提供，其余才到 Worker
          if (command === 'serve' && !isPreview && config.assets)
            delete config.assets.run_worker_first
          if (demoUrl) {
            demoWorkerConfig(config, demoUrl)
            // 开发时配置只在内存里，运行条件直接给；构建的配置会写成文件，不写进去
            if (command === 'serve' && !isPreview) config.vars.LOCAL_DEMO = '1'
            return
          }
          // 本地开发时 Better Auth 的 baseURL 跟随 worktree 端口。
          if (command === 'serve' || process.env.APP_URL) {
            config.vars.APP_URL = process.env.APP_URL ?? `http://localhost:${port}`
            // smoke e2e 设为 false，断言未开启时 /dev/ui 返回 404。
            if (process.env.UI_PREVIEW !== undefined)
              config.vars.UI_PREVIEW = process.env.UI_PREVIEW
          }
          // pvuv e2e（playwright.pvuv.config.ts）在本地开发服务器上启用 pvuv。只在 serve 时覆盖：
          // 生产构建（即使设置了 APP_URL）不读环境里残留的 PVUV_SITE(S)、PLAUSIBLE_*，构建产物的 vars 只来自 wrangler.jsonc
          if (command === 'serve')
            for (const name of [
              'PVUV_SITE',
              'PVUV_SITES',
              'PLAUSIBLE_DOMAIN',
              'PLAUSIBLE_HOST',
            ] as const)
              if (process.env[name] !== undefined) config.vars[name] = process.env[name]
        },
      }),
      // 预渲染用的 preview 以 Cloudflare 插件选中的变量为准，缺失或为空的键用 .dev.vars.example 的假值补齐（CI 无本地变量时全部补齐），不改工作区文件
      demoUrl ? demoDevVars() : prerenderEnvFallback(),
      pricingSnapshotPlugin(
        demoUrl
          ? null
          : process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_CACHED,
      ),
      marketingPerformanceOptions(performanceOptionsFile, {
        ...templateConfig.marketing.performance,
        prerender: templateConfig.marketing.enabled,
      }),
      ...sitePlugins(),
    ],
  }
})

import { fileURLToPath } from 'node:url'
import type { Plugin } from 'vite'

const workerModule = fileURLToPath(new URL('./siteverify-worker.ts', import.meta.url))
const virtualId = 'virtual:e2e-siteverify-fixture'

/**
 * 本地 e2e 的 dev 服务器在 Worker 内拦截 Turnstile siteverify（siteverify-worker.ts）。
 * 不改产品代码：只在 Worker（ssr 环境）加载 packages/auth/src/protection.ts 时，在模块开头加一行导入。
 * 此前服务端经本机代理真实请求 siteverify，代理拨号超时得到 403、挂起时注册一直不返回（调查报告
 * ~/.claude/codex-specs/saas-template/investigate/e2e-register-load-report.md）。
 * 设 `E2E_REAL_TURNSTILE=1` 时不拦截，浏览器加载真实脚本、服务端连真实 siteverify。
 * 生产边界：生产构建（vite.config.ts / vite.node.config.ts）不引用本插件，scripts/check-payment-runtime.mjs
 * 禁止生产入口导入 e2e/ 下的模块；没有任何环境变量能打开拦截，E2E_REAL_TURNSTILE 只能关闭它。
 */
export function siteverifyFixture(): Plugin {
  return {
    name: 'e2e-siteverify-fixture',
    enforce: 'pre',
    // 只在 vite dev 中生效：即使误用 e2e 配置执行 vite build，产物里也不会有拦截
    apply: (_config, { command }) => command === 'serve' && process.env.E2E_REAL_TURNSTILE !== '1',
    resolveId(source) {
      if (source === virtualId) return workerModule
    },
    transform(code, id) {
      if (this.environment.name !== 'ssr' || !id.endsWith('/packages/auth/src/protection.ts'))
        return
      return { code: `import '${virtualId}'\n${code}`, map: null }
    },
  }
}

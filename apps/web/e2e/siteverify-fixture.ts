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
 */
export function siteverifyFixture(): Plugin {
  return {
    name: 'e2e-siteverify-fixture',
    enforce: 'pre',
    apply: () => process.env.E2E_REAL_TURNSTILE !== '1',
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

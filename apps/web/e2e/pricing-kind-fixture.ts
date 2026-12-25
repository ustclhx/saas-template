import { fileURLToPath } from 'node:url'
import type { Plugin } from 'vite'

const local = (path: string) => fileURLToPath(new URL(path, import.meta.url))

/**
 * 让同一个 dev 服务器按地址参数 `?e2e-pricing-kind=` 给出三种套餐类型的定价页（pricing-layout.spec.ts）。
 * 套餐类型是项目自有常量，服务端渲染与浏览器各读一份，所以两边都换成按地址取值的版本；没带参数时仍是项目的值。
 * 只在 vite dev 的 e2e 配置里引用，不改产品代码。
 */
export function pricingKindFixture(): Plugin {
  return {
    name: 'e2e-pricing-kind-fixture',
    enforce: 'pre',
    apply: 'serve',
    resolveId(source, importer) {
      // 夹具自己要读到真正的模块
      if (!importer?.includes('/src/')) return
      const server = this.environment.name === 'ssr'
      if (source.endsWith('/pricing-kind.project.ts'))
        return local(server ? './pricing-kind-worker.ts' : './pricing-kind-client.ts')
      if (server && source.endsWith('/pricing-loader.isomorphic.ts'))
        return local('./pricing-kind-worker.ts')
    },
  }
}

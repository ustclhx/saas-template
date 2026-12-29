import { fileURLToPath } from 'node:url'
import { normalizePath, type Plugin } from 'vite'
import { publicPricing } from '../src/features/marketing/public-pricing.ts'

const source = (name: string) =>
  normalizePath(fileURLToPath(new URL(`../src/features/marketing/${name}`, import.meta.url)))

/**
 * 浏览器生产构建里定价页模式是固定值。没开预告的项目，预告页换成空组件：它的文字和它引用的代码不进任何脚本，
 * 也不会让打包器为它另拆文件、改变首页要下载的脚本。做法同 client-analytics.ts。
 */
export function clientPricingMode(config: Parameters<typeof publicPricing>[0]): Plugin {
  const mode = publicPricing(config)
  const replaced = new Map([
    [source('pricing-mode.ts'), `export const PRICING_MODE = ${JSON.stringify(mode)}`],
    ...(mode === 'preview'
      ? []
      : [[source('pricing-preview-page.tsx'), 'export const PricingPreviewPage = () => null']]),
  ] as [string, string][])
  return {
    name: 'saas:client-pricing-mode',
    apply: 'build',
    enforce: 'pre',
    applyToEnvironment: (environment) => environment.name === 'client',
    load: (id) => replaced.get(normalizePath(id.split('?')[0] ?? '')),
  }
}

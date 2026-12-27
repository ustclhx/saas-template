import { fileURLToPath } from 'node:url'
import { defineConfig, normalizePath, type Plugin } from 'vite'
import appConfig from '../../vite.config.ts'
import { refuseRemote } from '../local-only.ts'
import { siteverifyFixture } from '../siteverify-fixture.ts'

// 带令牌地址 e2e 的 dev 配置：只在这个开发服务器里给 template.config.ts 填上 Cloudflare 统计令牌与 Clarity 项目，其余保持原样。
// 服务端与浏览器端都读这个值，两边加载的那份都改。
const configFile = normalizePath(
  fileURLToPath(new URL('../../../../template.config.ts', import.meta.url)),
)
const enableCloudflareAnalytics: Plugin = {
  name: 'token-address-e2e',
  enforce: 'pre',
  transform(code, id) {
    if (normalizePath(id.split('?')[0] ?? '') !== configFile) return
    if (!/^export default /m.test(code)) throw new Error('template.config.ts 没有默认导出')
    return {
      code: `${code.replace(/^export default /m, 'const original = ')}
export default { ...original, analytics: { ...original.analytics, cloudflareToken: 'e2e-token', clarityProjectId: 'e2eclarity' } }`,
      map: null,
    }
  },
}

export default defineConfig(async (env) => {
  refuseRemote('Token address e2e')
  if (env.command !== 'serve' || process.env.CLOUDFLARE_ENV)
    throw new Error('Token address e2e only supports local vite dev')
  const config = typeof appConfig === 'function' ? await appConfig(env) : await appConfig
  return {
    ...config,
    plugins: [enableCloudflareAnalytics, siteverifyFixture(), ...(config.plugins ?? [])],
  }
})

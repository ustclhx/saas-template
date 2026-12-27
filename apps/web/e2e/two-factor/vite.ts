import { fileURLToPath } from 'node:url'
import { defineConfig, normalizePath, type Plugin } from 'vite'
import appConfig from '../../vite.config.ts'
import { refuseRemote } from '../local-only.ts'
import { siteverifyFixture } from '../siteverify-fixture.ts'

// 两步验证登录 e2e 的 dev 配置：只在这个开发服务器里把 template.config.ts 的 auth.twoFactor 打开，
// 其余配置与实现保持原样（项目自己已经打开时不改）。浏览器端不读这个开关，只需改 Worker 加载的那份。
const configFile = normalizePath(
  fileURLToPath(new URL('../../../../template.config.ts', import.meta.url)),
)
const enableTwoFactor: Plugin = {
  name: 'two-factor-e2e',
  enforce: 'pre',
  transform(code, id) {
    if (this.environment.name === 'client' || normalizePath(id.split('?')[0] ?? '') !== configFile)
      return
    if (/\btwoFactor:\s*true\b/.test(code)) return
    const enabled = code.replace(/\btwoFactor:\s*false\b/, 'twoFactor: true')
    if (enabled === code)
      throw new Error('template.config.ts 的 auth 中没有写 twoFactor，e2e 无法打开两步验证')
    return { code: enabled, map: null }
  },
}

export default defineConfig(async (env) => {
  refuseRemote('Two-factor e2e')
  if (env.command !== 'serve' || process.env.CLOUDFLARE_ENV)
    throw new Error('Two-factor e2e only supports local vite dev')
  const config = typeof appConfig === 'function' ? await appConfig(env) : await appConfig
  return { ...config, plugins: [enableTwoFactor, siteverifyFixture(), ...(config.plugins ?? [])] }
})

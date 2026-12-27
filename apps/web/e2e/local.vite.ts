import { defineConfig } from 'vite'
import appConfig from '../vite.config.ts'
import { refuseRemote } from './local-only.ts'
import { siteverifyFixture } from './siteverify-fixture.ts'

// 主 e2e（playwright.config.ts）的 dev 配置：在应用配置上只加 Worker 内的 siteverify 拦截，其余保持原样。
export default defineConfig(async (env) => {
  refuseRemote('Local e2e fixtures')
  if (env.command !== 'serve' || process.env.CLOUDFLARE_ENV)
    throw new Error('Local e2e fixtures only support local vite dev')
  const config = typeof appConfig === 'function' ? await appConfig(env) : await appConfig
  return { ...config, plugins: [siteverifyFixture(), ...(config.plugins ?? [])] }
})

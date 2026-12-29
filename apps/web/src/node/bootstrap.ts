import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EnvValidationError, LOCAL_DEMO_HINT } from '@saas/config'
import { loadNodeEnv } from '@saas/config/node'
import { log } from '@saas/shared/log'
import templateConfig from '../../../../template.config.ts'
import { demoRunError } from '../server/demo-guard.ts'
import { initializeNodeObservability } from './observability.ts'
import { bridgeNodeObserver } from './observer-context.ts'

// 该文件构建为 index.mjs；只在直接执行时读取部署配置。preview 导入保持无副作用。
const direct = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
let application: typeof import('./http.ts')
try {
  // 直接判断构建常量，不经导入：esbuild 才会把演示的分支从正式产物里删掉
  if (typeof __LOCAL_DEMO__ === 'string') {
    const demoError = direct && demoRunError(process.env)
    if (demoError) throw demoError
  }
  // 本地演示不读部署配置，也不上报错误
  const config =
    direct && typeof __LOCAL_DEMO__ !== 'string' ? loadNodeEnv({ templateConfig }) : null
  const observer = direct
    ? await initializeNodeObservability({
        dsn: config?.SENTRY_DSN,
        environment: config?.SENTRY_ENVIRONMENT,
        release: __APP_VERSION__,
      })
    : undefined
  // Nitro/Start 与数据库/缓存模块必须在 SDK 初始化完成后才加载。
  const applicationPath = './application.mjs'
  application = await import(applicationPath)
  if (observer) await application.startNodeWeb(config, bridgeNodeObserver(observer))
} catch (error) {
  log.error(
    'node.web.start_failed',
    error instanceof EnvValidationError
      ? {
          fields: [...error.missing, ...error.invalid],
          ...(!['staging', 'production'].includes(process.env.SENTRY_ENVIRONMENT ?? '') && {
            hint: LOCAL_DEMO_HINT,
          }),
        }
      : {},
  )
  process.exit(1)
}
export const fetch = application.fetch

import { EnvValidationError, LOCAL_DEMO_VAR } from '@saas/config'

/**
 * 演示产物能不能运行。启动时要另外给出 LOCAL_DEMO=1：只有 `pnpm dev:demo`、`pnpm preview:demo` 会给，产物和配置里都不写，
 * 所以演示产物被拿去别处运行时一律拒绝，不看那里有没有设环境名。环境名写明是预发或正式时，给了也拒绝。
 * 只在演示构建里调用；正式入口遇到这个变量就拒绝（@saas/config 的 localDemoEnvError）。
 */
export function demoRunError(env: Readonly<Record<string, unknown>>): EnvValidationError | null {
  if (env.LOCAL_DEMO !== '1') return new EnvValidationError([LOCAL_DEMO_VAR], [])
  return env.SENTRY_ENVIRONMENT === 'staging' || env.SENTRY_ENVIRONMENT === 'production'
    ? new EnvValidationError([], [LOCAL_DEMO_VAR])
    : null
}

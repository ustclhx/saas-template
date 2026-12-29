import { EnvValidationError } from './env.ts'

/** 本地演示（`pnpm dev:demo`、`pnpm preview:demo`）的变量名；只由这两个命令设置 */
export const LOCAL_DEMO_VAR = 'LOCAL_DEMO'

/** 本机缺数据库或变量时附在日志里的提示 */
export const LOCAL_DEMO_HINT = '如果只是先看网站效果、不连接数据库，可以改用 pnpm dev:demo'

/**
 * 演示不能进预发与正式环境：普通产物遇到演示变量、演示产物被放进预发或正式环境，都不启动。
 * `demoBuild` 是构建时写死的常量，不看访问的域名与请求头。
 */
export function localDemoEnvError(
  env: Readonly<Record<string, unknown>>,
  demoBuild: boolean,
): EnvValidationError | null {
  const environment = env.SENTRY_ENVIRONMENT
  const deployed = environment === 'staging' || environment === 'production'
  return (demoBuild ? deployed : Boolean(env[LOCAL_DEMO_VAR]))
    ? new EnvValidationError([], [LOCAL_DEMO_VAR])
    : null
}

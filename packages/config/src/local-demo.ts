import { EnvValidationError } from './env.ts'

/** 本地演示（`pnpm dev:demo`、`pnpm preview:demo`）的变量名；只由这两个命令设置 */
export const LOCAL_DEMO_VAR = 'LOCAL_DEMO'

/** 本机缺数据库或变量时附在日志里的提示 */
export const LOCAL_DEMO_HINT = '如果只是先看网站效果、不连接数据库，可以改用 pnpm dev:demo'

/** 正式入口遇到演示变量就不启动。演示产物自己的运行条件在 apps/web/src/server/demo-guard.ts */
export function localDemoEnvError(
  env: Readonly<Record<string, unknown>>,
): EnvValidationError | null {
  return env[LOCAL_DEMO_VAR] ? new EnvValidationError([], [LOCAL_DEMO_VAR]) : null
}

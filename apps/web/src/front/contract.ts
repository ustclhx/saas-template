import type { ProjectFrontConfig } from './config.project.ts'

/** 前置 Worker 的绑定（wrangler.front.jsonc）。没有数据库、KV、队列与限流；项目自己的密钥在 project.ts 声明。 */
export interface FrontEnv {
  ASSETS: Fetcher
  /** 同一环境的主 Worker；只调用它的默认 fetch，具名入口会让主 Worker 的运行位置设置失效 */
  MAIN: Fetcher
  CF_VERSION_METADATA?: WorkerVersionMetadata
}

/** Response 直接返回；Request 为只用于查找静态文件的改写请求；undefined 表示不处理。 */
export type ProjectGateResult = Response | Request | undefined

/**
 * 两个项目钩子的写法。前置把项目的实现当作这两个类型来调用：参数写少了也成立，
 * 所以给钩子加参数时，项目里保留的旧写法（例如只收 request 与 env 的闸门）不用改。
 */
export type ProjectGate<Env> = (
  request: Request,
  env: Env,
  config: ProjectFrontConfig,
) => ProjectGateResult | Promise<ProjectGateResult>

export type ProjectFinalize<Env> = (
  request: Request,
  response: Response,
  context: FinalResponseContext<Env>,
) => Response | Promise<Response>

export interface FinalResponseContext<Env> {
  env: Env
  /** 构建时写入的公开配置（config.project.ts） */
  config: ProjectFrontConfig
  /** 不影响响应的后续工作（例如上报）放进这里，访客不用等它 */
  waitUntil(promise: Promise<unknown>): void
}

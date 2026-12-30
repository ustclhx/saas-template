// 项目自有：模板只创建本文件，之后不再修改。前置 Worker（front/index.ts）是全站唯一的公开入口，两个钩子都在这里执行。
// 只引用轻量模块：这里的代码会让每个页面的冷启动变慢，大小与启动耗时有上限。
import type { FinalResponseContext, FrontEnv, ProjectGateResult } from './contract.ts'

/** 项目钩子需要的密钥在这里声明，例如 `FrontEnv & { CRAWLER_REPORT_KEY?: string }`。站点标识、语言等公开配置写在 config.project.ts。 */
export type ProjectFrontEnv = FrontEnv

/**
 * 早于静态页生效的规则，例如 www 跳转、按域名选预渲染目录、非本站语言前缀返回 404。返回值：
 *   - Response：直接作为响应返回，不再查静态文件与主 Worker；
 *   - Request：只用于查找静态文件的改写请求（例如把 /about 改为 /sites/b/about），未命中时转给主 Worker 的仍是原始请求；
 *   - undefined：不处理。
 * 静态目录（server/static-files.ts）里的文件由静态层直接返回，不经过这里。
 * 要用公开配置时加第三个参数 `config: ProjectFrontConfig`（./config.project.ts）。模板这里留着两个参数：类型检查借此保证旧写法一直可用。
 */
export function gateProjectRequest(
  _request: Request,
  _env: ProjectFrontEnv,
): ProjectGateResult | Promise<ProjectGateResult> {
  return undefined
}

/**
 * 经过前置的每个响应（预渲染页、闸门、主 Worker）返回前调用一次，WebSocket 除外；能读到最终状态码，适合爬虫上报与整站 noindex。
 * 改响应头用 `withResponseHeaders(response, { 'x-robots-tag': 'noindex' })`（./response.ts），不要自己重建响应。
 * 例外：静态目录（server/static-files.ts）里存在的文件由静态层直接返回，不到这里；它们的响应头写在 public/_headers，
 * 整站 noindex 时在其中还没有 X-Robots-Tag 的目录下加上 `X-Robots-Tag: noindex`（模板是 /assets/*），不要写进 `/*`，同名头会重复。
 * 请求体可能已转给主 Worker，不能再读。抛错时只记录事件名与错误类型，并返回原响应。
 * 钩子里需要更多定位信息的，自己记录固定文字，不要把异常正文写进日志。
 */
export function finalizeResponse(
  _request: Request,
  response: Response,
  _context: FinalResponseContext<ProjectFrontEnv>,
): Response | Promise<Response> {
  return response
}

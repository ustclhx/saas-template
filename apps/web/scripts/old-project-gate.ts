import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const OLD_GATE = fileURLToPath(new URL('../src/server/project-gate.ts', import.meta.url))

/** 旧闸门文件不再被任何入口调用：留着它，里面的跳转、选页规则会悄悄失效，所以构建直接停下并写明怎么迁移 */
export function assertNoOldProjectGate(file = OLD_GATE): void {
  if (!existsSync(file)) return
  throw new Error(`apps/web/src/server/project-gate.ts 已停用，里面的规则不会再执行。把它们移到 apps/web/src/front/project.ts，然后删除旧文件：
- 跳转（如 www 到主域、默认语言前缀到无前缀）：在 gateProjectRequest(request, env, config) 里返回 Response.redirect(地址, 301)。
- 站内改写（如按域名选预渲染目录）：在 gateProjectRequest 里返回改写后的 new Request(新地址, request)，只用于查找静态文件，没找到时主 Worker 收到的仍是原请求。
- 第二个参数现在直接是 env，不再是 { env, envValid }；前置只有 ASSETS、MAIN 与版本信息，自己的密钥在 ProjectFrontEnv 声明。
- staticFirst 已取消，删掉即可：静态页由前置 Worker 返回，不受主 Worker 配置错误影响。确实要在某种情况下停掉静态页的，在 gateProjectRequest 里自己返回错误响应。
- 整站 noindex：在 finalizeResponse 里返回 withResponseHeaders(response, { 'x-robots-tag': 'noindex' })（./response.ts）；由静态层直接返回的目录不经过钩子，在 apps/web/public/_headers 里只给还没有 X-Robots-Tag 的目录加一次 X-Robots-Tag: noindex（模板是 /assets/*），不要写进 /*，同名头会重复。
- 需要最终状态码的上报（如爬虫访问）：移到 finalizeResponse，用 context.waitUntil 发送。
- 没有前置 Worker 的自托管项目（apps/web/src/front 不存在）：这些规则在 Node 上从未执行过，确认不需要后直接删除旧文件。
- 旧闸门若放在别的路径，同样要移到 apps/web/src/front/project.ts；本检查只认默认路径。`)
}

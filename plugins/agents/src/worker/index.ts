import { env as workerEnv } from 'cloudflare:workers'
import { log } from '@saas/shared/log'
import { getWebRuntime, pluginUnavailable } from '@web/server/runtime.ts'
import { routeAgentRequest } from 'agents'
import { registerAgentDeletionSteps } from '../core/deletion.ts'
import { agentInstanceCleaner, setAgentInstanceCleaner } from '../instances.ts'
import { registerPluginAgentTools as registerAgentTools } from '../registry.ts'
import type { AgentConversation } from './agent.ts'
import { authorizeAgentRequest } from './gate.ts'
import { registerWorkerPlugins } from './services.ts'

// agents 插件的 Worker 入口（openspec add-ai-agents 决策 2、12）：default 导出 fetch 前置处理，只接管 `/agents/` 前缀，
// 由 plugins.worker.gen.ts 在首个动态请求时加载，登记副作用在 setup 里（不放模块顶层）。前置处理运行在 web 的请求运行时中
// （server/cloudflare/dynamic.ts 的 withWebRuntime），复用站点会话与按请求创建的数据库客户端。
// Durable Object 类在 exports.ts（entries.workerExports），由 Worker 入口启动时导出。

interface AgentsEnv {
  AGENT_CONVERSATION: DurableObjectNamespace<AgentConversation>
}

/**
 * 由 plugins.worker.gen.ts 的 setupWorkerPlugins 调用（首个动态请求，或实例首轮对话前的共享初始化）：汇总插件工具，
 * 并登记 Worker 插件注册表（工具 services 中的 AI 任务工作流取自其中，见 services.ts）。
 * 只做赋值、抛错时不留半截状态：工具名冲突等配置错误抛出后下一次整体重试（同样会失败，直到修正后重新发布），
 * 这类错误在 `pnpm test`（apps/web 的 plugins.worker.gen 用例）里就会报出。
 */
export function registerPluginAgentTools(
  tools: Parameters<typeof registerAgentTools>[0],
  workerPlugins: Parameters<typeof registerWorkerPlugins>[0] = [],
): void {
  registerAgentTools(tools)
  registerWorkerPlugins(workerPlugins)
}

/** 本插件的登记副作用（WorkerPluginModule.setup），每个隔离环境成功执行一次 */
function setup(): void {
  // 实例清理只在 web 内经 Durable Object 绑定发起（决策 7、12）：删除对话与删号共用。
  // 绑定缺失（未部署）时不登记，实例由自己的 alarm 自清理。
  const namespace = (workerEnv as unknown as Partial<AgentsEnv>).AGENT_CONVERSATION
  if (namespace)
    setAgentInstanceCleaner((conversationId) => namespace.getByName(conversationId).requestPurge())
  // 删号（7.2）：删除事务中删轮次与对话行，提交后清理实例。删团队空间按保留期处理，不注册步骤
  registerAgentDeletionSteps(agentInstanceCleaner)
}

const PREFIX = '/agents/'

const notFound = () => new Response('Not found', { status: 404 })

export default {
  setup,
  async fetch(request: Request, env: Cloudflare.Env): Promise<Response | undefined> {
    if (!new URL(request.url).pathname.startsWith(PREFIX)) return undefined
    const agentsEnv = env as unknown as AgentsEnv
    const runtime = getWebRuntime()
    // AGENT_CONVERSATION 缺失时只有对话连接不可用，公开页面照常（public-site-availability）
    if (pluginUnavailable(runtime, 'agents'))
      return new Response('Service unavailable', { status: 503 })
    const authorize = (req: Request, route: { name: string }) =>
      authorizeAgentRequest(req, route.name, { db: runtime.db, auth: runtime.auth })
    // routeAgentRequest 会把 env 中所有 Durable Object 绑定按 kebab-case 名暴露为 /agents/<binding>/…，
    // 只传入本插件的绑定，避免其他 Durable Object 被路由到。两个钩子都必须校验：SDK 自带的
    // HTTP 端点（如 get-messages）走 onBeforeRequest，WebSocket 连接走 onBeforeConnect。
    const response = await routeAgentRequest(
      request,
      { AGENT_CONVERSATION: agentsEnv.AGENT_CONVERSATION },
      { onBeforeConnect: authorize, onBeforeRequest: authorize },
    )
    if (response) return response
    log.warn('agents.route.miss', { path: new URL(request.url).pathname })
    return notFound()
  },
}

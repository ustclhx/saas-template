import { instrumentAgentWithSentry } from '@sentry/cloudflare'
import { sentryEnabled, sentryOptions } from '@web/server/cloudflare/sentry.ts'
import { AgentConversation as AgentConversationBase } from './agent.ts'

// agents 插件的类导出（清单 entries.workerExports）：web Worker 入口启动时原样导出，wrangler 按类名绑定。
// fetch 前置处理与工具登记在 index.ts，首个动态请求时才加载；实例经 setup.ts 在首轮对话前补上登记。
// Durable Object 中的错误上报 Sentry（任务 4.5）：与 web 相同的选项与开关，本地与未配置 DSN 时不启用
export const AgentConversation = instrumentAgentWithSentry(
  (env: Cloudflare.Env) => ({ ...sentryOptions(env), enabled: sentryEnabled(env) }),
  AgentConversationBase,
)

export { setAgentWorkerSetup } from './setup.ts'

import { createFileRoute, Link } from '@tanstack/react-router'
import { m } from '@web/paraglide/messages.js'
import { getAgentConversation } from '../../../../src/web/agents.functions.ts'
import { AgentChatPage } from '../../../../src/web/chat-page.tsx'
import { AgentChatSkeleton } from '../../../../src/web/chat-skeleton.tsx'

export const Route = createFileRoute('/app/$slug/agents/$conversationId')({
  loader: ({ params }) =>
    getAgentConversation({
      data: { slug: params.slug, conversationId: params.conversationId },
    }),
  staleTime: 0,
  head: ({ loaderData }) => ({
    meta: loaderData ? [{ title: loaderData.conversation.title || m.agents_untitled() }] : [],
  }),
  // 骨架默认留在路由表里，每个页面都会下载；单独拆包（pending-component.scan.test.ts 检查）
  codeSplitGroupings: [['component'], ['pendingComponent'], ['notFoundComponent']],
  component: AgentConversationPage,
  pendingComponent: AgentChatSkeleton,
  // 对话区头部即页面标题；输入区贴底，不显示浮动语言 / 主题控件（与文本对话页一致）
  staticData: { shellTitle: false, floatingControls: false },
  notFoundComponent: AgentConversationNotFound,
})

/** 顶部条不显示标题（staticData.shellTitle = false），两种布局下这里都是页面 h1，与对话不存在页一致 */
function AgentConversationNotFound() {
  const { slug } = Route.useParams()
  return (
    <section className="grid gap-2">
      <h1 className="font-semibold text-heading-lg">{m.agents_not_found_title()}</h1>
      <p>{m.agents_not_found_body()}</p>
      <Link to="/app/$slug/agents" params={{ slug }} className="underline">
        {m.agents_all_chats()}
      </Link>
    </section>
  )
}

function AgentConversationPage() {
  const page = Route.useLoaderData()
  const { slug } = Route.useParams()
  return <AgentChatPage key={page.conversation.id} slug={slug} page={page} />
}

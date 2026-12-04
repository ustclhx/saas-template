import { createFileRoute, notFound } from '@tanstack/react-router'
import { ConversationList } from '../../../../features/ai/conversation-list.tsx'
import { listConversations } from '../../../../features/ai/conversations.functions.ts'
import { m } from '../../../../paraglide/messages.js'
import { templateConfig } from '../../../../server/template-config.ts'

export const Route = createFileRoute('/app/$slug/chat/')({
  // 文字对话关闭时整组对话页不存在（服务端入口同样 404，见 server/feature-gates.ts）
  beforeLoad: () => {
    if (!templateConfig.billing.enabled || !templateConfig.ai.text.enabled) throw notFound()
  },
  loader: ({ params }) => listConversations({ data: { slug: params.slug } }),
  staleTime: 0,
  head: () => ({ meta: [{ title: m.chat_ui_chats() }] }),
  component: ConversationsPage,
})

function ConversationsPage() {
  const page = Route.useLoaderData()
  const { slug } = Route.useParams()
  return <ConversationList slug={slug} page={page} />
}

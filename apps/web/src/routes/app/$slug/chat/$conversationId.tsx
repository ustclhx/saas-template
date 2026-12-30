import { createFileRoute, Link, notFound, rootRouteId } from '@tanstack/react-router'
import { ChatPage } from '../../../../features/ai/chat-page.tsx'
import { ChatPageSkeleton } from '../../../../features/ai/chat-page-skeleton.tsx'
import { getConversation } from '../../../../features/ai/conversations.functions.ts'
import { getPickerModels } from '../../../../features/ai/model-picker.functions.ts'
import { aiTextEnabled } from '../../../../features/ai/text-enabled.ts'
import { m } from '../../../../paraglide/messages.js'

export const Route = createFileRoute('/app/$slug/chat/$conversationId')({
  // 文字对话关闭时整组对话页不存在（服务端入口同样 404，见 server/feature-gates.ts）
  beforeLoad: () => {
    // 用根路由的未找到页：留在空间布局里会显示「空间不存在」，让人以为整个空间不可用
    if (!aiTextEnabled()) throw notFound({ routeId: rootRouteId })
  },
  loader: async ({ params }) => {
    const input = { slug: params.slug, conversationId: params.conversationId }
    const [page, models] = await Promise.all([
      getConversation({ data: input }),
      getPickerModels({ data: { slug: params.slug, kind: 'text' } }),
    ])
    return { ...page, models }
  },
  staleTime: 0,
  head: ({ loaderData }) => ({
    meta: loaderData ? [{ title: loaderData.conversation.title || m.chat_ui_untitled() }] : [],
  }),
  // 骨架默认留在路由表里，每个页面都会下载；单独拆包（pending-component.scan.test.ts 检查）
  codeSplitGroupings: [['component'], ['pendingComponent'], ['notFoundComponent']],
  component: ConversationPage,
  pendingComponent: ChatPageSkeleton,
  // 对话区头部即页面标题（版式取舍 2），顶部条不再显示「对话」标题；
  // 输入区贴底，顶部布局下也不显示浮动语言 / 主题控件与页末设置行，避免遮挡发送按钮（#373）
  staticData: { shellTitle: false, floatingControls: false },
  notFoundComponent: ConversationNotFound,
})

/** 顶部条不显示标题（staticData.shellTitle = false），两种布局下这里都是页面 h1 */
function ConversationNotFound() {
  const { slug } = Route.useParams()
  return (
    <section className="grid gap-2">
      <h1 className="text-heading-lg font-semibold">{m.chat_ui_not_found_title()}</h1>
      <p>{m.chat_ui_not_found_body()}</p>
      <Link to="/app/$slug/chat" params={{ slug }} className="underline">
        {m.chat_ui_back_to_chats()}
      </Link>
    </section>
  )
}

function ConversationPage() {
  const page = Route.useLoaderData()
  const { slug } = Route.useParams()
  return (
    <ChatPage
      key={page.conversation.id}
      slug={slug}
      conversation={page.conversation}
      storedMessages={page.messages}
      models={page.models}
      readOnly={page.readOnly}
      initialFeedback={page.feedback}
    />
  )
}

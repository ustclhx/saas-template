import { createFileRoute, useRouter } from '@tanstack/react-router'
import { m } from '@web/paraglide/messages.js'
import { listAgentConversations } from '../../../../src/web/agents.functions.ts'
import { AgentListPage } from '../../../../src/web/list-page.tsx'
import { AgentListError, AgentListSkeleton } from '../../../../src/web/list-states.tsx'

export const Route = createFileRoute('/app/$slug/agents/')({
  loader: ({ params }) => listAgentConversations({ data: { slug: params.slug } }),
  staleTime: 0,
  head: () => ({ meta: [{ title: m.agents_title() }] }),
  component: AgentsPage,
  pendingComponent: AgentListSkeleton,
  errorComponent: AgentsError,
  // 桌面由正文页头承担页面 h1、顶部条不出标题；手机宽度标题回到顶部条（设计稿 ListMobile.dc.html）
  staticData: { shellTitle: 'mobile' },
})

function AgentsPage() {
  const page = Route.useLoaderData()
  const { slug } = Route.useParams()
  return <AgentListPage slug={slug} page={page} />
}

function AgentsError() {
  const router = useRouter()
  return <AgentListError onRetry={() => void router.invalidate()} />
}

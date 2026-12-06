import { createFileRoute, notFound, rootRouteId } from '@tanstack/react-router'
import { getPickerModels } from '../../../../features/ai/model-picker.functions.ts'
import { getTemporarySubjectChat } from '../../../../features/ai/subject-chat.functions.ts'
import { TemporarySubjectChat } from '../../../../features/ai/subject-chat.tsx'
import { aiTextEnabled } from '../../../../features/ai/text-enabled.ts'

/**
 * 临时上下文对话页（add-subject-chat design 决策 4）：地址只带签名令牌，上下文正文留在服务端 KV。
 * 令牌无效时提示并返回对话列表；过期时引导回签发时的原页面。
 */
export const Route = createFileRoute('/app/$slug/chat/context')({
  // 文字对话关闭时整组对话页不存在（服务端入口同样 404，见 server/feature-gates.ts）
  beforeLoad: () => {
    // 用根路由的未找到页：留在空间布局里会显示「空间不存在」，让人以为整个空间不可用
    if (!aiTextEnabled()) throw notFound({ routeId: rootRouteId })
  },
  validateSearch: (search: Record<string, unknown>) => ({
    token: typeof search.token === 'string' ? search.token.slice(0, 1024) : '',
  }),
  loaderDeps: ({ search }) => ({ token: search.token }),
  loader: async ({ params, deps }) => {
    if (!deps.token) return { page: { status: 'invalid' as const, readOnly: false }, models: [] }
    const [page, models] = await Promise.all([
      getTemporarySubjectChat({ data: { slug: params.slug, token: deps.token } }),
      getPickerModels({ data: { slug: params.slug, kind: 'text' } }),
    ])
    return { page, models }
  },
  staleTime: 0,
  head: () => ({ meta: [{ title: 'Chat' }] }),
  component: ContextChatPage,
  // 正文页头承担页面 h1（与对话页一致，设计规范 §6），侧边栏布局的顶部条不出标题；令牌无效、已过期时正文同样渲染 h1
  staticData: { shellTitle: false },
})

function ContextChatPage() {
  const { page, models } = Route.useLoaderData()
  const { slug } = Route.useParams()
  const { token } = Route.useSearch()
  return <TemporarySubjectChat slug={slug} token={token} page={page} models={models} />
}

import { createFileRoute } from '@tanstack/react-router'
import { m } from '@web/paraglide/messages.js'
import { getMediaSubmitPage } from '../../../../src/web/ai-media/page.functions.ts'
import { MediaSubmitPage } from '../../../../src/web/ai-media/page.tsx'

export const Route = createFileRoute('/app/$slug/media/new')({
  loader: ({ params }) => getMediaSubmitPage({ data: { slug: params.slug } }),
  staleTime: 0,
  head: () => ({ meta: [{ title: m.media_title() }] }),
  component: MediaPage,
  // 侧边栏布局下本页没有导航项：顶部条标题由路由声明，服务端首屏即输出（设计规范 §6）
  staticData: { shellPageTitle: () => m.media_title() },
})

function MediaPage() {
  const page = Route.useLoaderData()
  return <MediaSubmitPage key={page.workspaceId} page={page} />
}

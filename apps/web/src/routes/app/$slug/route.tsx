import { createFileRoute } from '@tanstack/react-router'
import { APP_LAYOUTS } from '../../../features/app-shell/layouts.tsx'
import { readSidebarOpen } from '../../../features/app-shell/sidebar-state.ts'
import { usePageAccount } from '../../../features/auth/page-account.ts'
import { useSignedInHint } from '../../../features/i18n/signed-in.ts'
import { NotificationsProvider } from '../../../features/notifications/store.tsx'
import { getWorkspacePage } from '../../../features/workspace/workspace.functions.ts'
import { m } from '../../../paraglide/messages.js'
import { templateConfig } from '../../../server/template-config.ts'

export const Route = createFileRoute('/app/$slug')({
  beforeLoad: async ({ params }) => ({
    workspacePage: await getWorkspacePage({ data: { slug: params.slug } }),
    // 折叠状态：首屏服务端读 cookie 直接按状态渲染，避免闪动（tasks 8.3）
    sidebarOpen: readSidebarOpen(),
  }),
  loader: ({ context }) => context.workspacePage,
  staleTime: 0,
  head: ({ loaderData }) => ({
    meta: loaderData ? [{ title: m.app_document_title({ name: loaderData.workspace.name }) }] : [],
  }),
  component: WorkspaceLayout,
  notFoundComponent: WorkspaceNotFound,
})

/** 空间不存在：渲染在布局之外，套用当前布局的应用页容器（设计规范 §6.3），唯一的 h1 为 heading-lg 半粗 */
function WorkspaceNotFound() {
  return (
    <main
      className={
        templateConfig.ui.appLayout === 'sidebar'
          ? 'mx-auto grid w-full max-w-6xl content-start gap-2 px-4 py-6 md:px-8'
          : 'mx-auto grid w-full max-w-4xl content-start gap-2 p-6'
      }
    >
      <h1 className="font-semibold text-heading-lg">{m.app_workspace_not_found()}</h1>
      <p>{m.app_workspace_no_access()}</p>
      <a href="/app" className="underline">
        {m.app_go_workspace()}
      </a>
    </main>
  )
}

function WorkspaceLayout() {
  useSignedInHint()
  const page = Route.useLoaderData()
  // 侧边栏与浮动的语言菜单写账号设置时带上本页加载的账号（page-account.ts）
  usePageAccount(page.user.id)
  const { sidebarOpen } = Route.useRouteContext()
  const Layout = APP_LAYOUTS[templateConfig.ui.appLayout]
  // 顶部条铃铛与首页通知区共用一份通知数据与 30 秒轮询（评审清单 #90），按空间重建
  return (
    <NotificationsProvider key={page.workspace.slug} slug={page.workspace.slug}>
      <Layout page={page} sidebarOpen={sidebarOpen} />
    </NotificationsProvider>
  )
}

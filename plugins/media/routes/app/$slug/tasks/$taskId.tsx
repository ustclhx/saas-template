import { createFileRoute, Link } from '@tanstack/react-router'
import { useAppShellBarAvailable } from '@web/features/app-shell/bar.tsx'
import { m } from '@web/paraglide/messages.js'
import { checkMediaTaskPage } from '../../../../src/web/ai-media/page.functions.ts'
import { MediaTaskDetailPage } from '../../../../src/web/ai-media/tasks-page.tsx'

export const Route = createFileRoute('/app/$slug/tasks/$taskId')({
  // 只确认任务存在，详情仍由页面轮询；不存在时 404（与对话不存在一致）
  loader: ({ params }) =>
    checkMediaTaskPage({ data: { slug: params.slug, taskId: params.taskId } }),
  staleTime: 0,
  head: () => ({ meta: [{ title: m.media_tasks_detail() }] }),
  component: TaskDetail,
  notFoundComponent: TaskNotFound,
  // 侧边栏布局下顶部条标题由路由声明（导航项是任务列表），服务端首屏即输出（设计规范 §6）；
  // 任务不存在时外壳不取它，顶部条仍是导航项名称
  staticData: { shellPageTitle: () => m.media_tasks_detail() },
})

/**
 * 侧边栏布局下顶部条 h1 是导航项名称，这里是 h2（text-title 16 半粗，不大于顶部条 h1）；
 * 顶部布局下这里是页面 h1（heading-lg 24）。设计规范 §3.2、§6
 */
function TaskNotFound() {
  const { slug } = Route.useParams()
  const inShell = useAppShellBarAvailable()
  return (
    <section className="grid gap-2">
      {inShell ? (
        <h2 className="font-semibold text-title">{m.media_tasks_not_found_title()}</h2>
      ) : (
        <h1 className="text-heading-lg font-semibold">{m.media_tasks_not_found_title()}</h1>
      )}
      <p>{m.media_tasks_not_found()}</p>
      <Link to="/app/$slug/tasks" params={{ slug }} className="underline">
        {m.media_tasks_back()}
      </Link>
    </section>
  )
}

function TaskDetail() {
  const { workspacePage } = Route.useRouteContext()
  const { taskId } = Route.useParams()
  return (
    <MediaTaskDetailPage
      key={`${workspacePage.workspace.id}:${taskId}`}
      page={workspacePage}
      taskId={taskId}
    />
  )
}

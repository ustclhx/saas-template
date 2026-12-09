import { createFileRoute, useRouter } from '@tanstack/react-router'
import { adminListSearch } from '@web/features/admin/list.ts'
import { listAdminConfirmations } from '../../src/web/confirmations.functions.ts'
import { ConfirmationsError, ConfirmationsPage } from '../../src/web/confirmations-page.tsx'
import { ConfirmationsSkeleton } from '../../src/web/confirmations-skeleton.tsx'

// 后台待确认列表（openspec add-admin-step-up 任务 4.3）：守卫沿用 /admin 布局与 adminMiddleware
export const Route = createFileRoute('/admin/confirmations')({
  validateSearch: (search: Record<string, unknown>) => {
    const { offset, view } = adminListSearch(['view'])(search)
    return view === 'history' ? { offset, view: 'history' as const } : { offset }
  },
  loaderDeps: ({ search }) => search,
  // 标题经 import() 取：beforeLoad 与 head 不拆包，静态导入后台文案会进所有页面的水合脚本（任务 5.4）
  beforeLoad: async ({ context }) => ({
    title: (await import('../../src/web/admin-titles.ts')).adminTitles.confirmations(
      context.admin.locale,
    ),
  }),
  loader: ({ deps }) =>
    listAdminConfirmations({ data: { view: deps.view ?? 'pending', offset: deps.offset } }),
  staleTime: 0,
  head: ({ match }) => ({ meta: [{ title: match.context.title }] }),
  // 加载骨架带后台文案，单独拆包（默认不拆 pendingComponent，会进水合脚本）
  codeSplitGroupings: [['component'], ['pendingComponent'], ['errorComponent']],
  component: ConfirmationsRoute,
  pendingComponent: ConfirmationsSkeleton,
  errorComponent: ConfirmationsRouteError,
})

function ConfirmationsRoute() {
  const search = Route.useSearch()
  return (
    <ConfirmationsPage
      data={Route.useLoaderData()}
      view={search.view ?? 'pending'}
      offset={search.offset}
    />
  )
}

function ConfirmationsRouteError() {
  const router = useRouter()
  return <ConfirmationsError onRetry={() => void router.invalidate()} />
}

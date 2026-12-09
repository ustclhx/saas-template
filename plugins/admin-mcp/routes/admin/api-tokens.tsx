import { createFileRoute, useRouter } from '@tanstack/react-router'
import { getAdminApiTokens } from '../../src/web/api-tokens-list.functions.ts'
import { ApiTokensPage } from '../../src/web/api-tokens-page.tsx'
import { ApiTokensError } from '../../src/web/api-tokens-states.tsx'

// 后台 API 令牌页：守卫沿用 /admin 布局与 adminMiddleware，非管理员与其他后台页面一样 404
export const Route = createFileRoute('/admin/api-tokens')({
  // 标题经 import() 取：beforeLoad 与 head 不拆包，静态导入后台文案会进所有页面的水合脚本（任务 5.4）
  beforeLoad: async ({ context }) => ({
    title: (await import('../../src/web/admin-titles.ts')).adminTitles.apiTokens(
      context.admin.locale,
    ),
  }),
  loader: () => getAdminApiTokens(),
  staleTime: 0,
  head: ({ match }) => ({ meta: [{ title: match.context.title }] }),
  component: TokensRoute,
  errorComponent: TokensError,
})

function TokensRoute() {
  return <ApiTokensPage data={Route.useLoaderData()} />
}

function TokensError() {
  const router = useRouter()
  return <ApiTokensError onRetry={() => void router.invalidate()} />
}

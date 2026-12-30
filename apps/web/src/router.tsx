import { createRouter } from '@tanstack/react-router'
import { createIsomorphicFn } from '@tanstack/react-start'
import { RootError, RootNotFound } from './features/app-shell/root-fallbacks.project.tsx'
import { installMissingPageLocale, localeRewrite } from './features/i18n/routing.ts'
import { routeTree } from './routeTree.gen'
import { securityNonce } from './security-context.server.ts'
import { templateConfig } from './server/template-config.ts'

const getNonce = createIsomorphicFn()
  .server(() => securityNonce())
  .client(() => undefined)

const prepareLocale = createIsomorphicFn()
  .server(() => {})
  .client(installMissingPageLocale)

export function getRouter() {
  prepareLocale()
  // 保留文件路由类型供同一源码编译；关闭模块的页面不加入运行时路由树。
  if (!templateConfig.marketing.enabled) {
    routeTree.addChildren(
      Object.values(routeTree.children ?? {}).filter(
        (route) =>
          !/^\/(?:pricing|blog|docs|legal|newsletter|waitlist|api\/(?:newsletter|waitlist)|sitemap\.xml|robots\.txt|llms\.txt|indexnow\.txt|guides)(?:\/|$)/.test(
            route.options.path ?? '',
          ),
      ),
    )
  }
  const nonce = getNonce()
  return createRouter({
    routeTree,
    ...(nonce ? { ssr: { nonce } } : {}),
    scrollRestoration: true,
    // 404 与兜底错误界面由项目自有的 root-fallbacks.project.tsx 提供（默认为模板页面）。
    defaultNotFoundComponent: RootNotFound,
    // 子路由的未处理错误渲染在根布局的 Outlet 中；根路由自身的错误见 __root.tsx 的 errorComponent
    defaultErrorComponent: RootError,
    rewrite: localeRewrite,
  })
}

declare module '@tanstack/react-router' {
  interface Register {
    router: ReturnType<typeof getRouter>
  }
}

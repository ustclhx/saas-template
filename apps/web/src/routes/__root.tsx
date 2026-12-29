import { themeInitScript } from '@saas/ui'
import {
  createRootRoute,
  type ErrorComponentProps,
  Outlet,
  useRouterState,
} from '@tanstack/react-router'
import { getAnnouncement } from '../features/admin/settings-announcement.functions.ts'
import { ProductAnalytics } from '../features/analytics/analytics.tsx'
import { analyticsHeadScripts } from '../features/analytics/head.ts'
import { cloudflareAllowed, pvuvPagePath } from '../features/analytics/page-path.isomorphic.ts'
import { AnnouncementBanner } from '../features/app-shell/announcement-banner.tsx'
import { ImpersonationBanner } from '../features/app-shell/impersonation-banner.tsx'
import { RootError, RootNotFound } from '../features/app-shell/root-fallbacks.project.tsx'
import { isAppAreaPath } from '../features/i18n/app-area.ts'
import { getDocumentLang } from '../features/i18n/document-lang.isomorphic.ts'
import { LanguageAssist } from '../features/i18n/language-assist.tsx'
import { LanguageControls } from '../features/i18n/language-controls.tsx'
import { privateMeta } from '../features/seo/metadata.ts'
import { getAnalyticsSites, getSeoOrigin } from '../features/seo/origin.functions.ts'
import { getHtmlAttributes } from '../features/theme/html-attributes.isomorphic.ts'
import { RootDocument } from '../features/theme/root-document.tsx'
import { SiteSettings } from '../features/theme/site-settings.tsx'
import { templateConfig } from '../server/template-config.ts'
import appCss from '../styles/app.css?url'

export const Route = createRootRoute({
  beforeLoad: ({ location }) => ({
    htmlAttributes: getHtmlAttributes(location.pathname),
    documentLang: getDocumentLang(location.pathname),
  }),
  loader: async ({ location }) => {
    // 定价页每次请求都由服务端渲染，爬虫随时会来：这里不读公告（null 即「未读到」，横幅水合后自己取），
    // 不执行脚本的访问除到期的目录刷新外不连数据库，数据库可以缩容到零（production-neon §4）。
    const pricing = /^\/pricing\/?$/.test(location.pathname)
    // 公开页不为可选数据等冷库：公告读库有 500 ms 截止（server/optional-read.ts），超时按「暂未读到」返回，
    // 横幅水合后补读；站点地址与统计配置只读环境变量，不访问数据库。
    // 根加载数据会进入公开页的 HTML（分享页带共享缓存头），这里不放任何会话相关的内容：
    // 模拟登录横幅在水合后自行读取（impersonation-banner.tsx）。
    const [announcement, appUrl, { plausible, pvuv }] = await Promise.all([
      pricing ? null : getAnnouncement(),
      getSeoOrigin(),
      getAnalyticsSites(),
    ])
    // 未配置 pvuv 时不加这个键：水合数据与未引入 pvuv 时逐字节相同
    return { announcement, appUrl, plausible, ...(pvuv ? { pvuv } : {}) }
  },
  staleTime: Infinity,
  head: ({ matches, loaderData }) => ({
    meta: [
      { charSet: 'utf-8' },
      { name: 'viewport', content: 'width=device-width, initial-scale=1' },
      { title: 'SaaS Template' },
      ...privateMeta(matches.at(-1)?.pathname ?? '/'),
    ],
    // 全局样式（Tailwind + @saas/ui 主题），SSR 输出的 <head> 中直接引用，避免首屏无样式闪烁
    links: [
      { rel: 'stylesheet', href: appCss },
      { rel: 'icon', href: '/favicon.ico', sizes: 'any' },
    ],
    // 首屏前按偏好（未设置时跟随系统）给 <html> 设置 dark 类：<head> 内同步执行，避免刷新时先浅后深的闪烁
    scripts: [
      { children: themeInitScript() },
      ...analyticsHeadScripts(
        matches.at(-1)?.pathname ?? '/',
        templateConfig,
        loaderData?.plausible,
        loaderData && 'pvuv' in loaderData ? loaderData.pvuv : null,
        pvuvPagePath(matches.at(-1)?.pathname ?? '/'),
        cloudflareAllowed(matches.at(-1)?.pathname ?? '/'),
      ),
    ],
  }),
  component: RootComponent,
  // 404 与错误界面由项目自有的 root-fallbacks.project.tsx 提供，template-sync 更新本文件时不替换项目组件
  notFoundComponent: RootNotFound,
  errorComponent: RootErrorComponent,
})

/**
 * 根路由自身出错时（beforeLoad / loader / 渲染）会替换整个 RootComponent，这里补上 HTML 外壳，
 * 仍显示带站点导航的错误界面而不是框架默认错误页（public-site-availability）。
 */
function RootErrorComponent({ error }: ErrorComponentProps) {
  const context = useRouterState({
    select: (state) =>
      state.matches[0]?.context as
        | { htmlAttributes?: Record<string, string>; documentLang?: string }
        | undefined,
  })
  return (
    <RootDocument
      floatingControls
      htmlAttributes={context?.htmlAttributes ?? {}}
      lang={context?.documentLang}
    >
      <RootError error={error} />
    </RootDocument>
  )
}

function RootComponent() {
  const loaderData = Route.useLoaderData()
  const { announcement } = loaderData
  const { htmlAttributes, documentLang } = Route.useRouteContext()
  // 后台侧栏、认证页脚与工作台侧边栏布局自带控件，路由也可用 staticData.floatingControls = false 声明不需要，
  // 避免浮动控件遮挡正文。
  const inlineControlsRoute = useRouterState({
    select: (state) =>
      state.matches.some(
        (match) =>
          match.routeId.startsWith('/(auth)/') ||
          match.staticData.floatingControls === false ||
          // 只在工作台壳实际渲染时；空间不存在或出错时显示浮动控件
          (templateConfig.ui.appLayout === 'sidebar' &&
            match.routeId === '/app/$slug' &&
            match.status !== 'notFound' &&
            match.status !== 'error'),
      ),
  })
  const adminPage = useRouterState({
    select: (state) => /^\/admin(\/|$)/.test(state.location.pathname),
  })
  const hasInlineControls = inlineControlsRoute || adminPage
  const publicPage = useRouterState({
    select: (state) => !isAppAreaPath(state.location.pathname),
  })
  return (
    <RootDocument
      floatingControls={!hasInlineControls}
      htmlAttributes={htmlAttributes}
      lang={documentLang}
    >
      <ProductAnalytics pvuvConfigured={'pvuv' in loaderData} />
      <ImpersonationBanner />
      <AnnouncementBanner initial={announcement} poll={!adminPage} />
      {templateConfig.i18n.enabled && !hasInlineControls && <LanguageControls />}
      <Outlet />
      {/* 语言提示条与首页记住语言：只在公开页、水合后挂载，服务端 HTML 中没有（multilingual-seo 4.2、4.4） */}
      {templateConfig.i18n.enabled && publicPage && <LanguageAssist />}
      {/* 手机端没有站点页脚的公开页：设置行放在页面末尾，底部留 80px 给右下悬浮按钮；有页脚时由页脚渲染，这里隐藏 */}
      {!hasInlineControls && (
        <SiteSettings className="border-t px-4 pt-4 pb-24 md:hidden print:hidden [body:has([data-site-footer])_&]:hidden" />
      )}
    </RootDocument>
  )
}

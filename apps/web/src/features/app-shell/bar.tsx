import { cn } from '@saas/ui'
import { createContext, type ReactNode, useContext } from 'react'
import { createPortal } from 'react-dom'

// 工作台顶部条的页面级扩展点（tasks 8.3）：页面渲染 <AppShellBar>，把标题、操作与进度条放进壳的顶部条，
// 壳不认识具体页面（阅读器等）。内容经 portal 挂到顶部条插槽，水合后才出现；服务端首屏与水合前
// 显示默认标题（路由 staticData.shellPageTitle，否则当前导航项名称）。标题插槽有内容时默认标题由 CSS 隐藏，
// 页面卸载（路由切换）后自动恢复；同一页面可渲染多个 AppShellBar，内容按渲染顺序追加。
// 固定的页面标题用 staticData.shellPageTitle（服务端首屏即输出，不闪），AppShellBar 的 title 只用于动态标题。

declare module '@tanstack/react-router' {
  interface StaticDataRouteOption {
    /**
     * false：页面自己渲染带 h1 标题的头部（如对话页的「全部对话」+ 标题行），侧边栏布局的顶部条不显示标题，
     * 只保留菜单、通知与语言 / 主题切换（openspec add-ai-chat-components，设计稿 chat-components/Main.dc.html）。
     * 'mobile'：顶部条标题（默认标题即导航项名称）只在抽屉断点（768px）以下显示，桌面由页面正文页头承担 h1，
     * 页面在侧边栏布局下把正文页头加 max-md:hidden（如 agents 列表，设计稿 agents/List.dc.html、ListMobile.dc.html）。
     * 按 CSS 断点切换，服务端首屏与水合后一致；DOM 中两个 h1 任一宽度下只有一个可见，另一个 display:none、不进无障碍树。
     */
    shellTitle?: boolean | 'mobile'
    /**
     * 侧边栏布局顶部条的本页标题（如 () => m.media_tasks_detail()），供没有导航项的子页面使用；
     * 取最深一个声明的路由（该路由渲染 notFound 状态时不取）。只决定标题文字，顶部条出不出标题仍由 shellTitle 决定（'mobile' 时同样按此取值）。
     * staticData 只存在于路由定义上，不进入服务端脱水数据（router-core 的 dehydrateMatch 只序列化
     * loaderData 等字段），两端各自调用，跟随当前语言。
     */
    shellPageTitle?: () => string
  }
}

export interface AppShellBarSlots {
  title: HTMLElement | null
  actions: HTMLElement | null
  progress: HTMLElement | null
}

export const AppShellBarContext = createContext<AppShellBarSlots | null>(null)

/** 是否在提供顶部条插槽的工作台壳里（顶部布局中为 false，页面应自行渲染自己的工具条） */
export function useAppShellBarAvailable() {
  return useContext(AppShellBarContext) !== null
}

/**
 * 页面标题（设计规范 §3.2、§6）：侧边栏布局下顶部条的标题就是页面 h1，正文不重复；
 * 顶部布局没有该插槽，由页面自己渲染唯一的 h1（heading-lg，24）。
 */
export function TopbarPageTitle({
  children,
  className,
}: {
  children: ReactNode
  className?: string
}) {
  if (useAppShellBarAvailable()) return null
  return <h1 className={cn('text-heading-lg font-semibold', className)}>{children}</h1>
}

export interface AppShellBarProps {
  /** 替换默认标题，渲染在顶部条的 h1 中（如当前文档名或面包屑） */
  title?: ReactNode
  /** 顶部条右侧操作（如导出按钮），排在语言与主题切换之前 */
  actions?: ReactNode
  /** 顶部条底边的进度条位置（如阅读进度），宽度占满顶部条 */
  progress?: ReactNode
}

export function AppShellBar({ title, actions, progress }: AppShellBarProps) {
  const slots = useContext(AppShellBarContext)
  if (!slots) return null
  return (
    <>
      {title != null && slots.title ? createPortal(title, slots.title) : null}
      {actions != null && slots.actions ? createPortal(actions, slots.actions) : null}
      {progress != null && slots.progress ? createPortal(progress, slots.progress) : null}
    </>
  )
}

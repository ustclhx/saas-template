import type { UiAppLayout } from '@saas/config'
import type { ReactElement } from 'react'
import type { WorkspacePage } from '../workspace/components.tsx'
import { SidebarLayout } from './sidebar-layout.tsx'
import { TopbarLayout } from './topbar-layout.tsx'

export interface AppLayoutProps {
  readonly page: WorkspacePage
  /** 侧边栏折叠状态（首屏读 cookie）；不带侧边栏的布局忽略 */
  readonly sidebarOpen: boolean
}

/**
 * 应用区布局登记表：template.config.ts 的 ui.appLayout 每个取值对应一个布局（类型要求齐全）。
 * 每个布局都要渲染个人菜单（account-menu.tsx）里的退出入口，layouts.test.tsx 逐个核对。
 */
export const APP_LAYOUTS: Record<UiAppLayout, (props: AppLayoutProps) => ReactElement> = {
  sidebar: ({ page, sidebarOpen }) => <SidebarLayout page={page} defaultOpen={sidebarOpen} />,
  topbar: ({ page }) => <TopbarLayout page={page} />,
}

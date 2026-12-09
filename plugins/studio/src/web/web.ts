import { LayoutGrid, Sparkles } from '@saas/ui/icons'
import { createServerOnlyFn } from '@tanstack/react-start'
import type { WebPluginModule } from '@web/features/plugins/contract.ts'
import { m } from '@web/paraglide/messages.js'
import { m as adminM } from '@web/paraglide-admin/messages.js'
import { templateConfig } from '@web/server/template-config.ts'
import { enabledStudioKinds } from '../kinds.ts'
import { studioWorksList, studioWorksModerate } from './admin-mcp-tools.ts'
import { countStudioAwaitingReview, countStudioOpenReports } from './admin-pending.ts'

// 没有启用的模式（插件配置与模板 AI 开关求交为空）时两个入口都不显示，页面同样返回 404。
const studio = () => enabledStudioKinds(templateConfig).length > 0

export default {
  appNav: [
    {
      group: 'tools',
      items: [
        {
          id: 'studio',
          label: m.studio_create,
          icon: Sparkles,
          to: '/app/$slug/studio',
          order: 20,
          topbarOrder: 20,
          visible: studio,
        },
      ],
    },
    {
      group: 'content',
      items: [
        {
          id: 'studio-works',
          label: m.studio_my_works,
          icon: LayoutGrid,
          to: '/app/$slug/studio/works',
          order: 5,
          topbarOrder: 5,
          visible: studio,
        },
      ],
    },
  ],
  sitemaps: ['/sitemap-gallery.xml'],
  adminNav: [
    // 后台作品审核（add-media-studio 任务 7.2）：数量 = 待审核 + 已隐藏（design 决策 8），
    // 读取入口按需 import()，不进后台入口包的水合闭包
    {
      group: 'operations',
      to: '/admin/studio',
      search: { offset: 0 },
      label: adminM.studio_admin_nav,
      order: 80,
      count: () =>
        import('./moderation.functions.ts').then(({ getAdminStudioWorkCount }) =>
          getAdminStudioWorkCount(),
        ),
    },
  ],
  // 后台概况「待处理」（admin-charts-console 任务 1.4）；文案沿用审核页分栏名，概况页改版时换成专用文案
  adminPending: [
    {
      id: 'studio-review',
      label: adminM.studio_admin_tab_pending,
      to: '/admin/studio',
      search: { offset: 0 },
      visible: studio,
      count: countStudioAwaitingReview,
    },
    {
      id: 'studio-reports',
      label: adminM.studio_admin_tab_reported,
      to: '/admin/studio',
      search: { offset: 0, queue: 'reported' },
      visible: studio,
      count: countStudioOpenReports,
    },
  ],
} satisfies WebPluginModule

export const adminMcpTools = createServerOnlyFn(() => ({
  'studio.works.list': studioWorksList,
  'studio.works.moderate': studioWorksModerate,
}))

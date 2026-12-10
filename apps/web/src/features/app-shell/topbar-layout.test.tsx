import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { baseLocale, overwriteGetLocale } from '../../paraglide/runtime.js'

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children }: { children: React.ReactNode }) => <a href="/">{children}</a>,
  // 子路由：顶部布局下页面自己渲染页面标题 h1
  Outlet: () => <h1 className="text-heading-lg font-semibold">Billing</h1>,
}))
vi.mock('../../server/template-config.ts', () => ({
  templateConfig: {
    billing: { enabled: true },
    features: { publicApi: false },
    ai: { text: { enabled: false } },
    credits: { enabled: true },
  },
}))
vi.mock('../notifications/bell.tsx', () => ({ NotificationBell: () => null }))
vi.mock('../credits/daily-notice.tsx', () => ({ DailyCreditsNotice: () => null }))
vi.mock('../workspace/components.tsx', () => ({ WorkspaceSwitcher: () => null }))
vi.mock('./registry.ts', () => ({ resolveAppNav: () => [], TEMPLATE_NAV_IDS: [] }))

import { TopbarLayout } from './topbar-layout.tsx'

beforeEach(() => overwriteGetLocale(() => baseLocale))
afterEach(() => overwriteGetLocale(() => baseLocale))

const page = {
  role: 'owner',
  readOnly: false,
  workspace: { id: 'w', name: 'Personal', slug: 'personal', isPersonal: true },
  user: { name: 'Tester', email: 'tester@example.com' },
  dailyCredits: null,
} as unknown as Parameters<typeof TopbarLayout>[0]['page']

describe('顶部布局', () => {
  it('空间名称是普通文字（title 半粗），一页只有页面自己的一个 h1', () => {
    const html = renderToStaticMarkup(<TopbarLayout page={page} />)
    expect(html).toContain(
      '<p data-testid="workspace-name" title="Personal" class="min-w-0 flex-1 truncate font-semibold text-title">Personal</p>',
    )
    expect(html.match(/<h1[\s>]/g)).toHaveLength(1)
    expect(html).toContain('<h1 class="text-heading-lg font-semibold">Billing</h1>')
    // 页面区可收窄，单行截断的长标题不撑出横向滚动
    expect(html).toContain('<main class="min-w-0">')
  })
})

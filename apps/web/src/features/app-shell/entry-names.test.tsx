// @vitest-environment happy-dom
import { uiAppLayouts } from '@saas/config'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { m } from '../../paraglide/messages.js'
import { baseLocale, locales, overwriteGetLocale } from '../../paraglide/runtime.js'

// 「账户设置」（当前账户）与「个人资料与安全」（登录者本人）是两个页面，入口名必须一眼分得清。
// 叫法见 docs/design-system.md §6.6；项目在 nav.project.ts 登记的条目也在检查范围内。

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    children,
    to,
    params: _params,
    search: _search,
    activeOptions: _activeOptions,
    ...props
  }: Record<string, unknown>) => (
    <a {...props} href={String(to)}>
      {children as React.ReactNode}
    </a>
  ),
  Outlet: () => null,
  useRouterState: ({ select }: { select: (state: unknown) => unknown }) =>
    select({ location: { pathname: '/app/personal' }, matches: [] }),
}))
vi.mock('../notifications/bell.tsx', () => ({ NotificationBell: () => null }))
vi.mock('../credits/daily-notice.tsx', () => ({ DailyCreditsNotice: () => null }))
vi.mock('../workspace/components.tsx', () => ({ WorkspaceSwitcher: () => null }))
vi.mock('../i18n/language-controls.tsx', () => ({ LanguageControls: () => null }))
vi.mock('../theme/theme-toggle.tsx', () => ({ ThemeToggle: () => null }))
vi.mock('../auth/auth-client.ts', () => ({ signOut: vi.fn() }))

import { APP_LAYOUTS } from './layouts.tsx'
import './registry.ts'

Element.prototype.scrollIntoView ??= () => {}
Element.prototype.hasPointerCapture ??= () => false
Element.prototype.setPointerCapture ??= () => {}
Element.prototype.releasePointerCapture ??= () => {}
Reflect.deleteProperty(Element.prototype, 'animate')
window.matchMedia ??= ((query: string) => ({
  matches: true,
  media: query,
  addEventListener: () => {},
  removeEventListener: () => {},
})) as unknown as typeof window.matchMedia

afterEach(() => {
  cleanup()
  overwriteGetLocale(() => baseLocale)
})

const page = {
  role: 'owner',
  readOnly: false,
  planKey: null,
  multiTenant: false,
  memberCount: 1,
  spaces: [],
  workspace: { id: 'w', name: 'Team One', slug: 'team-one', isPersonal: false },
  user: { name: 'Tester', email: 'tester@example.com' },
  dailyCredits: null,
} as unknown as Parameters<(typeof APP_LAYOUTS)['topbar']>[0]['page']

/** 看得到的名字：侧边栏条目另有一份 aria-hidden 的占位文字，不算在内 */
function entry(element: Element) {
  const visible = element.cloneNode(true) as Element
  for (const hidden of visible.querySelectorAll('[aria-hidden="true"]')) hidden.remove()
  return {
    name: element.getAttribute('aria-label') ?? visible.textContent?.trim() ?? '',
    href: element.getAttribute('href'),
  }
}

describe('同一布局的导航与个人菜单没有重名入口', () => {
  for (const layout of uiAppLayouts) {
    for (const locale of locales) {
      it(`${layout} / ${locale}`, { timeout: 20_000 }, async () => {
        overwriteGetLocale(() => locale)
        const Layout = APP_LAYOUTS[layout]
        render(<Layout page={page} sidebarOpen />)
        const navigation = [...document.querySelectorAll('nav a')].map(entry)
        const trigger = screen.getByRole('button', {
          name: m.app_shell_account_menu({ name: 'Tester' }),
        })
        act(() => trigger.focus())
        fireEvent.keyDown(trigger, { key: 'Enter' })
        await screen.findByRole('menu', {}, { timeout: 5_000 })
        const entries = [...navigation, ...screen.getAllByRole('menuitem').map(entry)]

        // 两个设置页都在，避免查询失效时空跑通过
        const hrefs = entries.map(({ href }) => href)
        expect(hrefs).toContain('/app/$slug/settings')
        expect(hrefs).toContain('/account')

        const names = entries.map(({ name }) => name)
        expect(names).toContain(m.app_workspace_settings())
        const repeated = names.filter((name, index) => names.indexOf(name) !== index)
        expect(
          repeated,
          `重名入口：${repeated.join('、')}。给其中一个换名字，叫法见 docs/design-system.md §6.6`,
        ).toEqual([])
      })
    }
  }
})

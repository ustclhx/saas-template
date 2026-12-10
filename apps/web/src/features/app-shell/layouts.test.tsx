// @vitest-environment happy-dom
import { uiAppLayouts } from '@saas/config'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { m } from '../../paraglide/messages.js'

// 每种应用区布局都要有退出登录入口：曾经只有侧边栏布局有，选顶部布局的项目前台无法退出。
// 新增布局（APP_LAYOUTS 里多一项）漏了账户菜单时，这里失败。

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    children,
    to: _to,
    params: _params,
    search: _search,
    activeOptions: _activeOptions,
    ...props
  }: Record<string, unknown>) => (
    <a href="/" {...props}>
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
const auth = vi.hoisted(() => ({ signOut: vi.fn() }))
vi.mock('../auth/auth-client.ts', () => auth)

import { APP_LAYOUTS } from './layouts.tsx'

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

// 全量单元测试并行时渲染整个布局偏慢，等待放宽到 5 秒
const WAIT = { timeout: 5_000 }

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  auth.signOut.mockReset()
})

const page = {
  role: 'owner',
  readOnly: false,
  planKey: null,
  multiTenant: false,
  memberCount: 1,
  spaces: [],
  workspace: { id: 'w', name: 'Team One', slug: 'personal', isPersonal: true },
  user: { name: 'Tester', email: 'tester@example.com' },
  dailyCredits: null,
} as unknown as Parameters<(typeof APP_LAYOUTS)['topbar']>[0]['page']

async function openAccountMenu() {
  // 上一次的菜单在收起动画结束前仍在页面上，会被当成新打开的菜单；先等它消失
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull(), WAIT)
  const trigger = screen.getByRole('button', {
    name: m.app_shell_account_menu({ name: 'Tester' }),
  })
  act(() => trigger.focus())
  fireEvent.keyDown(trigger, { key: 'Enter' })
  await screen.findByRole('menu', {}, WAIT)
  return screen.getByRole('menuitem', { name: m.app_shell_sign_out() })
}

describe('每种应用区布局都有退出登录入口', () => {
  it('登记表覆盖 ui.appLayout 的全部取值', () => {
    expect(Object.keys(APP_LAYOUTS).sort()).toEqual([...uiAppLayouts].sort())
  })

  for (const layout of uiAppLayouts) {
    it(`${layout}：账户菜单里有「退出登录」，点了退出并进入登录页；失败时提示`, {
      timeout: 20_000,
    }, async () => {
      const Layout = APP_LAYOUTS[layout]
      const assign = vi.fn()
      vi.spyOn(window, 'location', 'get').mockReturnValue({
        ...window.location,
        assign,
      } as Location)

      auth.signOut.mockResolvedValue({ error: { message: 'down' } })
      render(<Layout page={page} sidebarOpen />)
      fireEvent.click(await openAccountMenu())
      expect(await screen.findByRole('alert', {}, WAIT)).toHaveProperty(
        'textContent',
        m.app_shell_sign_out_failed(),
      )
      expect(assign).not.toHaveBeenCalled()

      auth.signOut.mockResolvedValue({ error: null })
      fireEvent.click(await openAccountMenu())
      await waitFor(() => expect(assign).toHaveBeenCalledWith('/login'), WAIT)
      expect(auth.signOut).toHaveBeenCalledTimes(2)
    })
  }
})

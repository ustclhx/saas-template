// @vitest-environment happy-dom
import { ACCOUNT_SWITCHED } from '@saas/auth/account-user'
import { redirect } from '@tanstack/react-router'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { m } from '../../paraglide/messages.js'
import { baseLocale, type Locale, locales, overwriteGetLocale } from '../../paraglide/runtime.js'
import { templateConfig } from '../../server/template-config.ts'
import { MessageFeedback } from '../ai/chat-extras.tsx'
import { NotificationBell } from '../notifications/bell.tsx'
import { NotificationCenter } from '../notifications/center.tsx'
import {
  type NotificationPage,
  NotificationsContext,
  type NotificationsState,
} from '../notifications/store.tsx'
import { AFTER_SIGN_IN_PATH, signInCallbackURL, signInDestination } from './auth-client.ts'
import { BANNED_ERROR, isLoginRedirect, sessionEndMessage } from './session-end.ts'

// 应用区页面上的写入（页头铃铛、通知区、对话回复评分）：会话失效转到本页语言的登录页，登录后回到同一页同一节；
// 封禁留在本页提示；服务器错误仍提示重试；提示不随另一标签页改掉的语言变。

vi.mock('@tanstack/react-router', async (original) => ({
  ...(await original<typeof import('@tanstack/react-router')>()),
  Link: ({ children }: { children: React.ReactNode }) => <a href="/">{children}</a>,
  useRouter: () => ({ navigate: vi.fn() }),
  useLocation: () => 'notifications',
}))
vi.mock('../notifications/notifications.functions.ts', () => ({
  getNotifications: vi.fn(),
  readNotifications: vi.fn(),
}))
Element.prototype.scrollIntoView = vi.fn()
// happy-dom 的 Web Animations 在取消时让 finished 拒绝（未处理）；去掉 animate，motion 改用脚本动画
Object.defineProperty(Element.prototype, 'animate', { value: undefined, configurable: true })

const PAGE: NotificationPage = {
  rows: [
    {
      id: '01890000-0000-7000-8000-000000000001',
      userId: 'u',
      workspaceId: 'w',
      type: 'test',
      title: 'Report ready',
      body: null,
      link: null,
      readAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    },
  ],
  unread: 1,
  hasMore: false,
}

const assign = vi.fn()
const visit = (url: string) =>
  vi.stubGlobal('location', Object.assign(new URL(url, 'http://localhost'), { assign }))

beforeEach(() => {
  assign.mockReset()
  vi.stubGlobal('matchMedia', () => ({
    matches: true,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  overwriteGetLocale(() => baseLocale)
})

const withNotifications = (children: React.ReactNode, error: unknown) => {
  const state: NotificationsState = {
    slug: 'u-1',
    status: 'ready',
    page: PAGE,
    refresh: vi.fn(async () => {}),
    markRead: vi.fn().mockRejectedValue(error),
    revealCenter: vi.fn(),
    revealRequest: 0,
    acknowledgeReveal: () => false,
  }
  render(<NotificationsContext.Provider value={state}>{children}</NotificationsContext.Provider>)
}

const WRITES = [
  {
    write: '铃铛：全部标为已读',
    show: async (error: unknown, locale: Locale) => {
      withNotifications(<NotificationBell />, error)
      await act(async () => fireEvent.click(screen.getByTestId('notification-bell')))
      return screen.getByRole('button', { name: m.notifications_mark_all_read({}, { locale }) })
    },
    retry: m.notifications_action_failed,
  },
  {
    write: '铃铛：单条标为已读',
    show: async (error: unknown, locale: Locale) => {
      withNotifications(<NotificationBell />, error)
      await act(async () => fireEvent.click(screen.getByTestId('notification-bell')))
      return screen.getByRole('button', {
        name: m.notifications_mark_read({ title: 'Report ready' }, { locale }),
      })
    },
    retry: m.notifications_action_failed,
  },
  {
    write: '通知区：全部标为已读',
    show: async (error: unknown, locale: Locale) => {
      withNotifications(<NotificationCenter />, error)
      return screen.getByRole('button', { name: m.notifications_mark_all_read({}, { locale }) })
    },
    retry: m.notifications_action_failed,
  },
  {
    write: '对话回复评分',
    show: async (error: unknown, locale: Locale) => {
      render(
        <MessageFeedback messageId="r" value={null} onChange={vi.fn().mockRejectedValue(error)} />,
      )
      return screen.getByRole('button', { name: m.subject_chat_feedback_up({}, { locale }) })
    },
    retry: m.subject_chat_feedback_failed,
  },
] as const

const otherLocale = locales.find((locale) => locale !== baseLocale)
const loginPath = (locale: Locale) =>
  templateConfig.i18n.enabled && locale !== baseLocale ? `/${locale.toLowerCase()}/login` : '/login'
const LANGUAGE_PAIRS: readonly (readonly [page: Locale, other: Locale, login: string])[] =
  otherLocale
    ? [
        [baseLocale, otherLocale, loginPath(baseLocale)],
        [otherLocale, baseLocale, loginPath(otherLocale)],
      ]
    : [[baseLocale, baseLocale, loginPath(baseLocale)]]

describe.each(LANGUAGE_PAIRS)('页面语言 %s（另一标签页换成 %s）', (page, other, login) => {
  const submit = async (show: (typeof WRITES)[number]['show'], error: unknown) => {
    visit('/app/u-1?tab=a#notifications')
    overwriteGetLocale(() => page)
    const button = await show(error, page)
    overwriteGetLocale(() => other)
    await act(async () => fireEvent.click(button))
    return screen.getByRole('alert').textContent
  }

  it.each(WRITES)('$write 时会话失效：登录后回到同一页同一节', async ({ show }) => {
    const text = await submit(show, redirect({ href: '/login', reloadDocument: true }))
    expect(text).toBe(m.account_errors_session_required({}, { locale: page }))
    const target = `${login}?redirect=${encodeURIComponent('/app/u-1?tab=a')}#notifications`
    expect(assign).toHaveBeenCalledExactlyOnceWith(target)
    // 登录页用现有的回跳函数接回片段
    visit(target)
    expect(signInCallbackURL()).toBe('/app/u-1?tab=a#notifications')
  })

  it.each(WRITES)('$write 时被封禁：留在本页提示', async ({ show }) => {
    const error = redirect({ href: `/login?error=${BANNED_ERROR}`, reloadDocument: true })
    expect(await submit(show, error)).toBe(m.account_errors_user_banned({}, { locale: page }))
    expect(assign).not.toHaveBeenCalled()
  })

  it.each(WRITES)('$write 时服务器出错：仍提示重试', async ({ show, retry }) => {
    const text = await submit(show, new Error('down'))
    expect([page, other].map((locale) => retry({}, { locale }))).toContain(text)
    expect(assign).not.toHaveBeenCalled()
  })
})

describe('sessionEndMessage 边界情况', () => {
  it('换号错误返回本页语言的账号已切换提示且不跳转', () => {
    visit('/account')
    const locale = otherLocale ?? baseLocale
    expect(sessionEndMessage(new Error(ACCOUNT_SWITCHED), locale)).toBe(
      m.account_errors_account_switched({}, { locale }),
    )
    expect(assign).not.toHaveBeenCalled()
  })

  it('非登录页跳转与普通错误返回 null', () => {
    expect(isLoginRedirect(redirect({ href: '/pricing' }))).toBe(false)
    expect(sessionEndMessage(redirect({ href: '/pricing' }), baseLocale)).toBeNull()
    expect(sessionEndMessage(new Error('other'), baseLocale)).toBeNull()
    expect(assign).not.toHaveBeenCalled()
  })
})

describe('signInDestination 与 signInCallbackURL 回跳校验', () => {
  const invitation = '/accept-invitation?id=01900000-0000-7000-8000-000000000001'

  it.each([
    ['/account', '/account'],
    ['/account?from=email', '/account?from=email'],
    ['/app', '/app'],
    ['/app/u-1', '/app/u-1'],
    ['/app/u-1/billing?tab=a', '/app/u-1/billing?tab=a'],
    [invitation, invitation],
  ])('放行合法的应用区与邀请回跳：%s', (target, expected) => {
    expect(signInDestination(`?redirect=${encodeURIComponent(target)}`)).toBe(expected)
  })

  it.each([
    'https://evil.example/app',
    '//evil.example/app',
    '/\\evil.example/app',
    'javascript:alert(1)',
    '/app/../admin',
    '/app/../login',
    '/app-evil',
    '/account-evil',
    '/pricing',
    '/admin',
    '/app/u-1\r\nSet-Cookie: a=1',
    '/app/u-1#notifications',
    `${invitation}&next=https://evil.example`,
  ])('拒绝非法或越出应用区的回跳：%s', (bad) => {
    expect(signInDestination(`?redirect=${encodeURIComponent(bad)}`)).toBe(AFTER_SIGN_IN_PATH)
  })

  it('回到应用区与帐户页时接回末尾片段，邀请页不接片段', () => {
    visit('/login?redirect=%2Fapp%2Fu-1%3Ftab%3Da#notifications')
    expect(signInCallbackURL()).toBe('/app/u-1?tab=a#notifications')

    visit('/login?redirect=%2Faccount#security')
    expect(signInCallbackURL()).toBe('/account#security')

    visit(`/login?redirect=${encodeURIComponent(invitation)}#ignored`)
    expect(signInCallbackURL()).toBe(invitation)
  })
})

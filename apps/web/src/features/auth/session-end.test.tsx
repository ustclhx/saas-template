// @vitest-environment happy-dom
import { ACCOUNT_SWITCHED } from '@saas/auth/account-user'
import { redirect } from '@tanstack/react-router'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { StrictMode, startTransition, useLayoutEffect, useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { m } from '../../paraglide/messages.js'
import {
  baseLocale,
  type Locale,
  locales,
  localizeHref,
  overwriteGetLocale,
} from '../../paraglide/runtime.js'
import { MessageFeedback } from '../ai/chat-extras.tsx'
import { ChatSession } from '../ai/chat-session.ts'
import { LANGUAGE_PAIRS, otherLocale } from '../i18n/test-locales.ts'
import { NotificationBell } from '../notifications/bell.tsx'
import { NotificationCenter } from '../notifications/center.tsx'
import {
  type NotificationPage,
  NotificationsContext,
  type NotificationsState,
} from '../notifications/store.tsx'
import {
  BANNED_ERROR,
  invitationHref,
  invitationLoginHref,
  isLoginRedirect,
  withCurrentPage,
} from './login-href.ts'
import { mailReturnURL, sessionEndMessage, signInErrorURL } from './session-end.ts'
import {
  AFTER_SIGN_IN_PATH,
  invitationDestination,
  signInCallbackURL,
  signInDestination,
} from './sign-in-destination.ts'
import { useMountedRef } from './use-mounted.ts'

// 应用区页面上的写入（页头铃铛、通知区、对话回复评分）：会话失效转到本页语言的登录页，登录后回到同一页同一节；
// 封禁留在本页提示；服务器错误仍提示重试；提示不随另一标签页改掉的语言变。

const route = vi.hoisted(() => ({ pathname: '/app/u-1', hash: 'notifications' }))
vi.mock('@tanstack/react-router', async (original) => ({
  ...(await original<typeof import('@tanstack/react-router')>()),
  Link: ({ children }: { children: React.ReactNode }) => <a href="/">{children}</a>,
  useRouter: () => ({ navigate: vi.fn() }),
  useLocation: ({
    select,
  }: {
    select: (location: { pathname: string; hash: string }) => unknown
  }) => select(route),
}))
vi.mock('../notifications/notifications.functions.ts', () => ({
  getNotifications: vi.fn(),
  readNotifications: vi.fn(),
}))
// 插件声明的回跳前缀由生成文件提供；这里换成固定值，用例不随项目启用哪些插件变
const plugin = vi.hoisted(() => ({ paths: [] as string[] }))
vi.mock('../../plugins.sign-in.gen.ts', () => ({
  get signInReturnPaths() {
    return plugin.paths
  },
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
  route.pathname = '/app/u-1'
  route.hash = 'notifications'
  plugin.paths = ['/gallery/']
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

  it('对话提交后已离开销毁（dispose）：旧请求返回会话失效不再把后来页面跳到登录页', async () => {
    visit('/app/u-1/billing')
    let rejectStart!: (reason?: unknown) => void
    const session = new ChatSession({
      slug: 'u-1',
      title: '',
      models: [
        {
          id: 'm1',
          key: 'general',
          pricing: { mode: 'per_call', credits: 1 },
          supportsThinking: false,
        },
      ],
      readOnly: false,
      start: () =>
        new Promise<string>((_resolve, reject) => {
          rejectStart = reject
        }),
    })
    const pending = session.submit('hello')
    session.dispose()
    rejectStart(redirect({ href: '/login', reloadDocument: true }))
    await pending
    expect(assign).not.toHaveBeenCalled()
    expect(session.state.startError).toBeNull()
  })

  it('组件卸载后旧写入返回会话失效：不触发当前页跳转', async () => {
    visit('/app/u-1/billing')
    let rejectMark!: (reason?: unknown) => void
    const state: NotificationsState = {
      slug: 'u-1',
      status: 'ready',
      page: PAGE,
      refresh: vi.fn(async () => {}),
      markRead: vi.fn(
        () =>
          new Promise<{ link: string | null }>((_resolve, reject) => {
            rejectMark = reject
          }),
      ),
      revealCenter: vi.fn(),
      revealRequest: 0,
      acknowledgeReveal: () => false,
    }
    const view = render(
      <NotificationsContext.Provider value={state}>
        <NotificationCenter />
      </NotificationsContext.Provider>,
    )
    fireEvent.click(screen.getByRole('button', { name: m.notifications_mark_all_read() }))
    view.unmount()
    rejectMark(redirect({ href: '/login', reloadDocument: true }))
    await act(async () => {
      await Promise.resolve()
    })
    expect(assign).not.toHaveBeenCalled()
  })

  it('并发切页卸载通知中心时，卸载布局清理阶段旧写入返回会话失效：不触发跳转', async () => {
    visit('/app/u-1/billing')
    let rejectMark!: (reason?: unknown) => void
    const state: NotificationsState = {
      slug: 'u-1',
      status: 'ready',
      page: PAGE,
      refresh: vi.fn(async () => {}),
      markRead: vi.fn(
        () =>
          new Promise<{ link: string | null }>((_resolve, reject) => {
            rejectMark = reject
          }),
      ),
      revealCenter: vi.fn(),
      revealRequest: 0,
      acknowledgeReveal: () => false,
    }
    let rejectTriggered = false
    function LayoutCleanupTrigger() {
      useLayoutEffect(
        () => () => {
          rejectTriggered = true
          rejectMark(redirect({ href: '/login', reloadDocument: true }))
        },
        [],
      )
      return null
    }
    let switchPage!: () => void
    function Host() {
      const [visible, setVisible] = useState(true)
      switchPage = () => startTransition(() => setVisible(false))
      return visible ? (
        <NotificationsContext.Provider value={state}>
          <NotificationCenter />
          <LayoutCleanupTrigger />
        </NotificationsContext.Provider>
      ) : (
        <div data-testid="next-page" />
      )
    }
    render(<Host />)
    fireEvent.click(screen.getByRole('button', { name: m.notifications_mark_all_read() }))
    await act(async () => {
      switchPage()
    })
    expect(rejectTriggered).toBe(true)
    expect(screen.getByTestId('next-page')).toBeTruthy()
    expect(assign).not.toHaveBeenCalled()
  })

  it('useMountedRef 在 StrictMode 下按 true → false → true → false 同步更新', () => {
    const states: boolean[] = []
    function Probe() {
      const mounted = useMountedRef()
      useLayoutEffect(() => {
        states.push(mounted.current)
        return () => {
          states.push(mounted.current)
        }
      }, [mounted])
      return null
    }
    const view = render(
      <StrictMode>
        <Probe />
      </StrictMode>,
    )
    expect(states).toEqual([true, false, true])
    view.unmount()
    expect(states).toEqual([true, false, true, false])
  })

  it.skipIf(!otherLocale)('铃铛在同一工作区站内切页后按新页面语言刷新提示', async () => {
    const other = otherLocale ?? baseLocale
    visit('/app/u-1')
    route.pathname = '/app/u-1'
    overwriteGetLocale(() => baseLocale)
    const state: NotificationsState = {
      slug: 'u-1',
      status: 'ready',
      page: PAGE,
      refresh: vi.fn(async () => {}),
      markRead: vi.fn().mockRejectedValue(redirect({ href: `/login?error=${BANNED_ERROR}` })),
      revealCenter: vi.fn(),
      revealRequest: 0,
      acknowledgeReveal: () => false,
    }
    const view = render(
      <NotificationsContext.Provider value={state}>
        <NotificationBell />
      </NotificationsContext.Provider>,
    )
    // 未切页时另一标签页改语言，铃铛内的错误提示保持原页语言
    await act(async () => fireEvent.click(screen.getByTestId('notification-bell')))
    overwriteGetLocale(() => other)
    await act(async () =>
      fireEvent.click(
        screen.getByRole('button', {
          name: m.notifications_mark_all_read({}, { locale: baseLocale }),
        }),
      ),
    )
    expect(screen.getByRole('alert').textContent).toBe(
      m.account_errors_user_banned({}, { locale: baseLocale }),
    )
    // 站内切到另一页后重新渲染，铃铛刷新为新页面语言
    route.pathname = '/app/u-1/billing'
    view.rerender(
      <NotificationsContext.Provider value={state}>
        <NotificationBell />
      </NotificationsContext.Provider>,
    )
    await act(async () =>
      fireEvent.click(
        screen.getByRole('button', { name: m.notifications_mark_all_read({}, { locale: other }) }),
      ),
    )
    expect(screen.getByRole('alert').textContent).toBe(
      m.account_errors_user_banned({}, { locale: other }),
    )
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
    ['/app/u-1?returnTo=%2Fapp%2Fu-1', '/app/u-1?returnTo=%2Fapp%2Fu-1'],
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
    '/gallery-evil/x',
    '/gallery',
    '/gallery/../admin',
    '/gallery\\x',
    '/gallery/x#top',
    '/gallery/%2fadmin',
    '/xx/gallery/remix/misty-lake',
    '//evil.example/gallery/x',
    '/app/u-1\r\nSet-Cookie: a=1',
    '/app/u-1#notifications',
    '/app/%2fadmin',
    '/app/u-1%2Fbilling',
    '/app/%5cevil',
    '/app/u-1%0a',
    '/app/u-1%1f',
    '/app/u-1%7f',
    `${invitation}&next=https://evil.example`,
    // 邀请地址只认「已启用的语言前缀 + 精确路径 + 合法编号」一种写法
    ...['', ...locales.map((locale) => `/${locale.toLowerCase()}`)].flatMap((prefix) => {
      const page = `${prefix}/accept-invitation`
      const id = invitation.split('=')[1] ?? ''
      return [
        `${page}?id=${id}#x`,
        `${page}?id=${id}&next=/app`,
        `${page}?next=/app&id=${id}`,
        `${page}?id=${id}\n`,
        `${page}?id=${id}/../../app`,
        `${page}?id=${id.slice(0, -1)}`,
        `${page}?id=not-an-id`,
        `${page}?id=`,
        page,
        `${page}/?id=${id}`,
        `${page}/x?id=${id}`,
        `${page}-evil?id=${id}`,
        `${prefix}/Accept-Invitation?id=${id}`,
        `${prefix}/accept%2dinvitation?id=${id}`,
        `${prefix}%2faccept-invitation?id=${id}`,
        `${prefix}/./accept-invitation?id=${id}`,
        `${prefix}/app/../accept-invitation?id=${id}`,
        `/${prefix}/accept-invitation?id=${id}`,
        `\\${prefix}/accept-invitation?id=${id}`,
        `https://evil.example${page}?id=${id}`,
        `//evil.example${page}?id=${id}`,
        `${page}?ID=${id}`,
        `${page}?id=${id.replaceAll('-', '%2d')}`,
        encodeURIComponent(`${page}?id=${id}`),
      ]
    }),
    `/xx${invitation}`,
    `/xx/zh${invitation}`,
    `/ZH${invitation}`,
    // 只多认邀请页，带语言前缀的其他页面照旧拒绝
    ...locales.flatMap((locale) => {
      const prefix = `/${locale.toLowerCase()}`
      return [`${prefix}/app`, `${prefix}/account`, `${prefix}/login`, `${prefix}/pricing`]
    }),
  ])('拒绝非法或越出允许范围的回跳：%s', (bad) => {
    expect(signInDestination(`?redirect=${encodeURIComponent(bad)}`)).toBe(AFTER_SIGN_IN_PATH)
  })

  it.each([...locales])('邀请从登录、注册到验证邮箱都保持同一份与同一种语言：%s', (locale) => {
    overwriteGetLocale(() => locale)
    const id = invitation.split('=')[1] ?? ''
    const page = localizeHref(invitation, { locale })
    expect(invitationHref(locale, id)).toBe(page)
    // 邀请页转到同一语言的登录页，登录、第三方登录与登录链接都回到它
    visit(invitationLoginHref(locale, id))
    expect(window.location.pathname).toBe(localizeHref('/login', { locale }))
    expect(signInCallbackURL()).toBe(page)
    expect(invitationDestination(page)).toBe(page)
    // 验证邮件回到结果页，结果页的「继续」再回到邀请
    visit(localizeHref(`/register?redirect=${encodeURIComponent(page)}`, { locale }))
    expect(signInCallbackURL()).toBe(page)
    const result = new URL(mailReturnURL('/verify-email'), 'http://localhost')
    expect(result.pathname).toBe(localizeHref('/verify-email', { locale }))
    expect([...result.searchParams]).toEqual([['redirect', page]])
  })

  it('没有合格的邀请时，验证与重置邮件的回跳地址不带参数', () => {
    for (const target of ['/app/u-1', '/account', `https://evil.example${invitation}`]) {
      visit(`/register?redirect=${encodeURIComponent(target)}`)
      for (const path of ['/verify-email', '/reset-password'] as const)
        expect(mailReturnURL(path)).toBe(localizeHref(path, { locale: baseLocale }))
    }
  })

  // 做同款与举报：登录后回到原页，各语言前缀保留；没启用声明它的插件时清单为空，不接受
  it.each([
    '/gallery/misty-lake',
    ...locales.map((locale) => localizeHref('/gallery/remix/misty-lake', { locale })),
  ])('插件公开页回跳：%s', (path) => {
    const search = `?redirect=${encodeURIComponent(path)}`
    expect(signInDestination(search)).toBe(path)
    plugin.paths = []
    expect(signInDestination(search)).toBe(AFTER_SIGN_IN_PATH)
  })

  it.each([...locales])('登录失败的去处保留语言、合格的目标与片段：%s', (locale) => {
    overwriteGetLocale(() => locale)
    const login = localizeHref('/login', { locale })
    for (const [target, hash, kept] of [
      [invitation, '', ''],
      ['/app/u-1?tab=a&q=1', '#notifications', '#notifications'],
      [invitation, '#ignored', ''],
    ]) {
      const query = `?redirect=${encodeURIComponent(target ?? '')}`
      visit(`${login}${query}${hash}`)
      expect(signInErrorURL()).toBe(`${login}${query}${kept}`)
    }
    for (const bad of ['https://evil.example/app', '//evil.example', '/admin', '/app/%2fadmin']) {
      visit(`${login}?error=x&redirect=${encodeURIComponent(bad)}`)
      expect(signInErrorURL()).toBe(login)
    }
    visit(login)
    expect(signInErrorURL()).toBe(login)
  })

  it.each([...locales])('站内跳转时会话失效：带上地址栏当前页与片段，整页打开：%s', (locale) => {
    overwriteGetLocale(() => locale)
    visit('/app/u-1/usage?page=2#ledger')
    const next = withCurrentPage(redirect({ href: '/login' })) as {
      options: Record<string, unknown>
    }
    const login = localizeHref('/login', { locale })
    expect(next.options).toMatchObject({
      href: `${login}?redirect=${encodeURIComponent('/app/u-1/usage?page=2')}#ledger`,
      reloadDocument: true,
      replace: true,
    })
    // 登录后回到同一页同一节
    visit(String(next.options.href))
    expect(signInCallbackURL()).toBe('/app/u-1/usage?page=2#ledger')
  })

  it('站内跳转到带令牌或过长的地址：登录页不带原地址与片段', () => {
    for (const path of [
      '/app/u-1/chat/context?token=T#x',
      '/app/u-1/billing-return?provider=stripe&providerRef=cs_1',
      `/app/u-1?q=${'a'.repeat(2000)}#x`,
    ]) {
      visit(path)
      expect(withCurrentPage(redirect({ href: '/login' }))).toMatchObject({
        options: { href: localizeHref('/login', { locale: baseLocale }) },
      })
    }
  })

  it('封禁提示、其他跳转与普通错误原样返回', () => {
    visit('/app/u-1/usage')
    for (const error of [
      redirect({ href: `/login?error=${BANNED_ERROR}` }),
      redirect({ href: '/pricing' }),
      new Error('x'),
    ])
      expect(withCurrentPage(error)).toBe(error)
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

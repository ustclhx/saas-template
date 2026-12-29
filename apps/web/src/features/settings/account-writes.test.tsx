// @vitest-environment happy-dom
import { ACCOUNT_SWITCHED, ACCOUNT_USER_HEADER } from '@saas/auth/account-user'
import { redirect } from '@tanstack/react-router'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { m } from '../../paraglide/messages.js'
import { baseLocale, type Locale, locales, overwriteGetLocale } from '../../paraglide/runtime.js'
import { LANGUAGE_PAIRS, otherLocale } from '../i18n/test-locales.ts'
import type { AccountView } from './account.ts'

// 旧标签页换号保护（@saas/auth/account-user）的行为测试：帐户页与删除团队空间的写入都带页面加载时的账号，
// 服务端回 409 ACCOUNT_SWITCHED 时显示翻译提示；另一标签页切换语言后，本页提示仍按页面渲染时的语言。
// 全局语言菜单见 i18n/language-controls.test.tsx，帐户页组件不引入 authClient 见 account-writes.scan.test.ts。

// Better Auth 客户端按账号缓存，创建时就记下 fetch，所以全文件用同一个替身，各用例只换它的返回值
const fetch = vi.hoisted(() => {
  const mock = vi.fn()
  globalThis.fetch = mock
  return mock
})
vi.mock('@tanstack/react-router', async (original) => ({
  ...(await original<typeof import('@tanstack/react-router')>()),
  useRouter: () => ({ invalidate: vi.fn() }),
}))
const deletion = vi.hoisted(() => ({ removeAccount: vi.fn(), removeWorkspace: vi.fn() }))
vi.mock('../deletion/deletion.functions.ts', () => deletion)
const signup = vi.hoisted(() => ({ claimSignupBonus: vi.fn() }))
vi.mock('../billing/signup.functions.ts', () => signup)

import { SignupBonusSection } from '../billing/signup-section.tsx'
import { DeletionSection } from '../deletion/deletion-section.tsx'
import {
  markSignedIn,
  readHomeLocale,
  rememberHomeLocale,
  signedInHint,
} from '../i18n/home-locale.ts'
import {
  EmailVerificationSection,
  PasswordSection,
  PreferencesSection,
  ProfileSection,
  TwoFactorSection,
} from './account-sections.tsx'

const password = { hasPassword: true, socialLogin: false, passwordAvailable: true }

afterEach(() => {
  cleanup()
  fetch.mockReset()
  deletion.removeAccount.mockReset()
  deletion.removeWorkspace.mockReset()
  signup.claimSignupBonus.mockReset()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  overwriteGetLocale(() => baseLocale)
})

const user: AccountView['user'] = {
  id: 'user-a',
  name: 'Alice',
  email: 'alice@example.com',
  emailVerified: true,
  image: null,
  locale: null,
  timezone: null,
  twoFactorEnabled: false,
}

describe('帐户页写入带页面加载时的账号', () => {
  it('保存资料：请求头带账号标记，409 时显示账号已切换', async () => {
    fetch.mockImplementation(async () =>
      Response.json({ code: ACCOUNT_SWITCHED, message: 'switched' }, { status: 409 }),
    )
    render(<ProfileSection user={user} />)
    fireEvent.click(screen.getByRole('button', { name: m.account_profile_submit() }))
    expect(await screen.findByText(m.account_errors_account_switched())).toBeTruthy()
    const [, init] = fetch.mock.calls[0] as unknown as [unknown, RequestInit]
    expect(new Headers(init.headers).get(ACCOUNT_USER_HEADER)).toBe('user-a')
  })

  it('删除团队空间：带账号与空间，409 时显示账号已切换', async () => {
    deletion.removeWorkspace.mockResolvedValue({
      ok: false,
      code: ACCOUNT_SWITCHED,
      message: 'switched',
      deletionCompleted: false,
      workspaces: [],
    })
    const workspace = { id: '0193a000-0000-7000-8000-000000000001', name: 'Acme Studio' }
    render(<DeletionSection accountUserId="user-a" workspace={workspace} supportEmail="s@x.test" />)
    fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'Acme Studio' } })
    fireEvent.click(screen.getByRole('button', { name: m.account_deletion_submit_workspace() }))
    expect(await screen.findByText(m.account_errors_account_switched())).toBeTruthy()
    expect(deletion.removeWorkspace).toHaveBeenCalledWith({
      data: { accountUserId: 'user-a', workspaceId: workspace.id },
    })
  })

  it('删号：带账号，409 时显示账号已切换', async () => {
    deletion.removeAccount.mockResolvedValue({
      ok: false,
      code: ACCOUNT_SWITCHED,
      message: 'switched',
      deletionCompleted: false,
      workspaces: [],
    })
    render(<DeletionSection accountUserId="user-a" supportEmail="s@x.test" />)
    fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'DELETE' } })
    fireEvent.click(screen.getByRole('button', { name: m.account_deletion_submit_account() }))
    expect(await screen.findByText(m.account_errors_account_switched())).toBeTruthy()
    expect(deletion.removeAccount).toHaveBeenCalledWith({ data: { accountUserId: 'user-a' } })
  })

  it('删号提交后组件先卸载再成功返回：仍清理本地登录与首页语言标记，但不触发跳转', async () => {
    const store = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, String(value)),
      removeItem: (key: string) => void store.delete(key),
    })
    const assign = vi.fn()
    vi.stubGlobal('location', Object.assign(new URL('http://localhost/account'), { assign }))
    markSignedIn()
    rememberHomeLocale(otherLocale ?? baseLocale)
    expect(signedInHint()).toBe(true)
    expect(readHomeLocale()).toBe(otherLocale ?? baseLocale)

    let resolveDelete!: (value: { ok: true }) => void
    deletion.removeAccount.mockImplementation(
      () =>
        new Promise<{ ok: true }>((resolve) => {
          resolveDelete = resolve
        }),
    )
    const view = render(<DeletionSection accountUserId="user-a" supportEmail="s@x.test" />)
    fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'DELETE' } })
    fireEvent.click(screen.getByRole('button', { name: m.account_deletion_submit_account() }))
    view.unmount()

    await act(async () => {
      resolveDelete({ ok: true })
      await Promise.resolve()
    })
    expect(signedInHint()).toBe(false)
    expect(readHomeLocale()).toBeNull()
    expect(assign).not.toHaveBeenCalled()
  })

  it('领取注册积分：带账号，被拒时显示账号已切换', async () => {
    signup.claimSignupBonus.mockResolvedValue({
      status: 'account_switched',
      code: ACCOUNT_SWITCHED,
    })
    render(
      <SignupBonusSection
        userId="user-a"
        email={user.email}
        verified
        credits={10}
        received={null}
      />,
    )
    fireEvent.click(await screen.findByRole('button', { name: m.billing_signup_claim() }))
    expect(await screen.findByText(m.account_errors_account_switched())).toBeTruthy()
    expect(signup.claimSignupBonus).toHaveBeenCalledWith({ data: { accountUserId: 'user-a' } })
  })

  it('领取成功后显示已到账，不再有领取按钮', async () => {
    signup.claimSignupBonus.mockResolvedValue({ status: 'granted', credits: 10 })
    render(
      <SignupBonusSection
        userId="user-a"
        email={user.email}
        verified
        credits={10}
        received={null}
      />,
    )
    fireEvent.click(await screen.findByRole('button', { name: m.billing_signup_claim() }))
    expect(await screen.findByText(m.billing_signup_received({ credits: 10 }))).toBeTruthy()
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('页面加载时已到账：显示实际数额；停发后领过的仍显示，没领过的不出现', () => {
    const section = (credits: number, received: number | null) => (
      <SignupBonusSection
        userId="user-a"
        email={user.email}
        verified
        credits={credits}
        received={received}
      />
    )
    const { container, rerender } = render(section(10, 8))
    expect(screen.getByText(m.billing_signup_received({ credits: 8 }))).toBeTruthy()
    expect(screen.queryByRole('button')).toBeNull()
    rerender(section(0, 8))
    expect(screen.getByText(m.billing_signup_received({ credits: 8 }))).toBeTruthy()
    rerender(section(0, null))
    expect(container.textContent).toBe('')
  })

  it('同一网络份数已满：说明换网络再试，按钮仍可再点', async () => {
    signup.claimSignupBonus.mockResolvedValue({ status: 'network_limited' })
    render(
      <SignupBonusSection
        userId="user-a"
        email={user.email}
        verified
        credits={10}
        received={null}
      />,
    )
    const button = await screen.findByRole('button', { name: m.billing_signup_claim() })
    fireEvent.click(button)
    expect(await screen.findByText(m.billing_signup_network_limited())).toBeTruthy()
    expect((button as HTMLButtonElement).disabled).toBe(false)
  })
})

describe('两步验证的状态文字', () => {
  // 页面数据在这里不会重新读取（invalidate 为空函数），状态只能来自接口的成功结果
  it('开启、关闭成功后立即变，不等页面数据重新读取', async () => {
    fetch.mockImplementation(async (input: RequestInfo | URL) =>
      Response.json(
        String(input instanceof Request ? input.url : input).endsWith('/two-factor/enable')
          ? { method: 'totp', totpURI: 'otpauth://totp/x?secret=A', backupCodes: ['a-b'] }
          : { status: true, token: 'session', user: {} },
      ),
    )
    render(<TwoFactorSection user={{ ...user, id: 'user-two-factor' }} hasPassword />)
    const section = within(screen.getByRole('region'))
    const state = () => section.getByRole('heading').nextElementSibling?.textContent
    expect(state()).toBe(m.account_twofactor_disabled())

    const enterPassword = () =>
      fireEvent.change(section.getByLabelText(m.account_twofactor_password()), {
        target: { value: 'correct-horse-battery' },
      })
    enterPassword()
    fireEvent.click(section.getByRole('button', { name: m.account_twofactor_enable() }))
    fireEvent.change(await section.findByLabelText(m.account_twofactor_code()), {
      target: { value: '123456' },
    })
    fireEvent.click(section.getByRole('button', { name: m.account_twofactor_verify() }))
    await waitFor(() => expect(state()).toBe(m.account_twofactor_enabled()))

    enterPassword()
    fireEvent.click(section.getByRole('button', { name: m.account_twofactor_disable() }))
    await waitFor(() => expect(state()).toBe(m.account_twofactor_disabled()))
  })
})

const REJECTIONS = [
  ['SESSION_REQUIRED', 401, m.account_errors_session_required],
  ['USER_BANNED', 403, m.account_errors_user_banned],
  [ACCOUNT_SWITCHED, 409, m.account_errors_account_switched],
] as const

const unverified = { ...user, emailVerified: false }
/** 帐户页每个经 Better Auth 写入的表单：渲染、填写，返回提交按钮的名称 */
const FORMS: readonly (readonly [string, () => void, (locale: Locale) => string])[] = [
  [
    '资料表单',
    () => void render(<ProfileSection user={user} />),
    (l) => m.account_profile_submit({}, { locale: l }),
  ],
  [
    '语言时区表单',
    () => void render(<PreferencesSection user={user} locales={locales} />),
    (l) => m.account_preferences_submit({}, { locale: l }),
  ],
  [
    '邮箱验证表单',
    () => void render(<EmailVerificationSection user={unverified} callbackError={undefined} />),
    (l) => m.account_verification_send({}, { locale: l }),
  ],
  [
    '改密码表单',
    () => {
      const { container } = render(<PasswordSection user={user} {...password} />)
      for (const input of container.querySelectorAll('input'))
        fireEvent.change(input, { target: { value: 'long-enough-1' } })
    },
    (l) => m.account_password_submit({}, { locale: l }),
  ],
  [
    '开启两步验证表单',
    () => {
      const { container } = render(<TwoFactorSection user={user} hasPassword />)
      for (const input of container.querySelectorAll('input'))
        fireEvent.change(input, { target: { value: 'long-enough-1' } })
    },
    (l) => m.account_twofactor_enable({}, { locale: l }),
  ],
  [
    '注册积分区发验证邮件',
    () =>
      void render(
        <SignupBonusSection
          userId="user-a"
          email={user.email}
          verified={false}
          credits={10}
          received={null}
        />,
      ),
    (l) => m.account_verification_send({}, { locale: l }),
  ],
]

describe.each(LANGUAGE_PAIRS)('页面语言 %s，另一标签页换成 %s', (page, other, login) => {
  it.each(
    FORMS.flatMap(([form, show, submit]) =>
      REJECTIONS.map(([code, status, text]) => ({ form, show, submit, code, status, text })),
    ),
  )('$form 被拒（$code）：提示用页面语言', async ({ show, submit, code, status, text }) => {
    fetch.mockImplementation(async () => Response.json({ code, message: 'rejected' }, { status }))
    overwriteGetLocale(() => page)
    show()
    const button = await screen.findByRole('button', { name: submit(page) })
    overwriteGetLocale(() => other)
    fireEvent.click(button)
    expect(await screen.findByText(text({}, { locale: page }))).toBeTruthy()
  })

  it('两次输入的新密码不一致：切换语言并重新渲染后提示仍用页面语言', async () => {
    overwriteGetLocale(() => page)
    const { rerender } = render(<PasswordSection user={user} {...password} />)
    fireEvent.change(screen.getByLabelText(m.account_password_current({}, { locale: page })), {
      target: { value: 'long-enough-0' },
    })
    fireEvent.change(screen.getByLabelText(m.account_password_next({}, { locale: page })), {
      target: { value: 'long-enough-1' },
    })
    const confirmInput = screen.getByLabelText(m.account_password_confirm({}, { locale: page }))
    const button = screen.getByRole('button', {
      name: m.account_password_submit({}, { locale: page }),
    })
    overwriteGetLocale(() => other)
    // 切换语言后触发同页重新渲染再填入不一致的确认密码，确保校验 schema 显式使用 pageLocale
    rerender(<PasswordSection user={{ ...user }} {...password} />)
    fireEvent.change(confirmInput, { target: { value: 'long-enough-2' } })
    fireEvent.click(button)
    expect(await screen.findByText(m.account_password_mismatch({}, { locale: page }))).toBeTruthy()
  })

  const workspace = { id: '0193a000-0000-7000-8000-000000000001', name: 'Acme Studio' }
  const confirmDelete = async (label: string, name: string) => {
    fireEvent.change(await screen.findByRole('textbox'), { target: { value: label } })
    return screen.getByRole('button', { name })
  }
  /** 直接调用 server function 的写入：会话中间件以转登录页的跳转拒绝 */
  const ACTIONS = [
    {
      action: '删号',
      fn: deletion.removeAccount,
      path: '/account',
      show: async () => {
        render(<DeletionSection accountUserId="user-a" supportEmail="s@x.test" />)
        return confirmDelete('DELETE', m.account_deletion_submit_account({}, { locale: page }))
      },
    },
    {
      action: '删团队',
      fn: deletion.removeWorkspace,
      path: '/app/acme/delete',
      show: async () => {
        render(
          <DeletionSection accountUserId="user-a" workspace={workspace} supportEmail="s@x.test" />,
        )
        return confirmDelete(
          'Acme Studio',
          m.account_deletion_submit_workspace({}, { locale: page }),
        )
      },
    },
    {
      action: '领取赠送积分',
      fn: signup.claimSignupBonus,
      path: '/account',
      show: async () => {
        render(
          <SignupBonusSection
            userId="user-a"
            email={user.email}
            verified
            credits={10}
            received={null}
          />,
        )
        return screen.findByRole('button', { name: m.billing_signup_claim({}, { locale: page }) })
      },
    },
  ]

  it.each(ACTIONS)(
    '$action 时会话失效：转到页面语言的登录页，登录后回到本页',
    async ({ fn, path, show }) => {
      const assign = vi.fn()
      vi.stubGlobal('location', Object.assign(new URL(`http://localhost${path}`), { assign }))
      fn.mockRejectedValue(redirect({ href: '/login', reloadDocument: true }))
      overwriteGetLocale(() => page)
      const button = await show()
      overwriteGetLocale(() => other)
      fireEvent.click(button)
      await waitFor(() =>
        expect(assign).toHaveBeenCalledExactlyOnceWith(
          `${login}?redirect=${encodeURIComponent(path)}`,
        ),
      )
      expect(
        await screen.findByText(m.account_errors_session_required({}, { locale: page })),
      ).toBeTruthy()
    },
  )

  it.each(ACTIONS)('$action 时账号被封禁：留在本页显示封禁提示', async ({ fn, path, show }) => {
    const assign = vi.fn()
    vi.stubGlobal('location', Object.assign(new URL(`http://localhost${path}`), { assign }))
    fn.mockRejectedValue(redirect({ href: '/login?error=USER_BANNED', reloadDocument: true }))
    overwriteGetLocale(() => page)
    const button = await show()
    overwriteGetLocale(() => other)
    fireEvent.click(button)
    expect(await screen.findByText(m.account_errors_user_banned({}, { locale: page }))).toBeTruthy()
    expect(assign).not.toHaveBeenCalled()
  })

  it.each(ACTIONS.slice(0, 2))(
    '$action 业务层返回 SESSION_REQUIRED：同样转到页面语言的登录页',
    async ({ fn, path, show }) => {
      const assign = vi.fn()
      vi.stubGlobal('location', Object.assign(new URL(`http://localhost${path}`), { assign }))
      fn.mockResolvedValue({
        ok: false,
        code: 'SESSION_REQUIRED',
        message: 'Sign in required',
        deletionCompleted: false,
        workspaces: [],
      })
      overwriteGetLocale(() => page)
      const button = await show()
      overwriteGetLocale(() => other)
      fireEvent.click(button)
      await waitFor(() =>
        expect(assign).toHaveBeenCalledExactlyOnceWith(
          `${login}?redirect=${encodeURIComponent(path)}`,
        ),
      )
      expect(
        await screen.findByText(m.account_errors_session_required({}, { locale: page })),
      ).toBeTruthy()
    },
  )

  it.each(ACTIONS)('$action 时换了账号：提示用页面语言', async ({ fn, show }) => {
    fn.mockResolvedValue({
      ok: false,
      status: 'account_switched',
      code: ACCOUNT_SWITCHED,
      message: 'switched',
      deletionCompleted: false,
      workspaces: [],
    })
    overwriteGetLocale(() => page)
    const button = await show()
    overwriteGetLocale(() => other)
    fireEvent.click(button)
    expect(
      await screen.findByText(m.account_errors_account_switched({}, { locale: page })),
    ).toBeTruthy()
  })
})

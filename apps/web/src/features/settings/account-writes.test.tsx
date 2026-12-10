// @vitest-environment happy-dom
import { ACCOUNT_SWITCHED, ACCOUNT_USER_HEADER } from '@saas/auth/account-user'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { m } from '../../paraglide/messages.js'
import type { AccountView } from './account.ts'

// 旧标签页换号保护（@saas/auth/account-user）的行为测试：帐户页与删除团队空间的写入都带页面加载时的账号，
// 服务端回 409 ACCOUNT_SWITCHED 时显示翻译提示。全局语言菜单见 i18n/language-controls.test.tsx，
// 帐户页组件不引入 authClient 见 account-writes.scan.test.ts。

vi.mock('@tanstack/react-router', () => ({ useRouter: () => ({ invalidate: vi.fn() }) }))
const deletion = vi.hoisted(() => ({ removeAccount: vi.fn(), removeWorkspace: vi.fn() }))
vi.mock('../deletion/deletion.functions.ts', () => deletion)
const signup = vi.hoisted(() => ({ claimSignupBonus: vi.fn() }))
vi.mock('../billing/signup.functions.ts', () => signup)

import { SignupBonusSection } from '../billing/signup-section.tsx'
import { DeletionSection } from '../deletion/deletion-section.tsx'
import { ProfileSection } from './account-sections.tsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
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
    const fetch = vi.fn(async () =>
      Response.json({ code: ACCOUNT_SWITCHED, message: 'switched' }, { status: 409 }),
    )
    vi.stubGlobal('fetch', fetch)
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

  it('领取注册积分：带账号，被拒时显示账号已切换', async () => {
    signup.claimSignupBonus.mockResolvedValue({
      status: 'account_switched',
      code: ACCOUNT_SWITCHED,
    })
    render(<SignupBonusSection userId="user-a" email={user.email} verified credits={10} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Claim signup credits' }))
    expect(await screen.findByText(m.account_errors_account_switched())).toBeTruthy()
    expect(signup.claimSignupBonus).toHaveBeenCalledWith({ data: { accountUserId: 'user-a' } })
  })
})

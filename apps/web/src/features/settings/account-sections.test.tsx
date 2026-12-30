// @vitest-environment happy-dom
import type { ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { m } from '../../paraglide/messages.js'
import { baseLocale, overwriteGetLocale } from '../../paraglide/runtime.js'
import { templateConfig } from '../../server/template-config.ts'
import { SignupBonusSection } from '../billing/signup-section.tsx'
import { DeletionSection } from '../deletion/deletion-section.tsx'
import type { AccountView } from './account.ts'
import {
  EmailVerificationSection,
  PasswordSection,
  PreferencesSection,
  TwoFactorSection,
} from './account-sections.tsx'
import { ACCOUNT_COPY } from './copy.ts'

vi.mock('@tanstack/react-router', async (original) => ({
  ...(await original<typeof import('@tanstack/react-router')>()),
  useRouter: () => ({}),
  Link: ({ to, children }: { to: string; children: string }) => <a href={to}>{children}</a>,
}))

const user: AccountView['user'] = {
  id: 'user',
  name: 'User',
  email: 'user@example.com',
  emailVerified: true,
  image: null,
  locale: null,
  timezone: null,
  twoFactorEnabled: false,
}

beforeEach(() => overwriteGetLocale(() => baseLocale))
afterEach(() => overwriteGetLocale(() => baseLocale))

it('renders the preferences heading for the configured i18n mode', () => {
  const html = renderToStaticMarkup(<PreferencesSection user={user} locales={[baseLocale]} />)
  const heading = templateConfig.i18n.enabled
    ? m.account_preferences_heading()
    : m.account_preferences_timezoneheading()
  expect(html.match(/<h2[^>]*>(.*?)<\/h2>/)?.[1]).toBe(heading)
})

// 生成器 --i18n false 时产品有意不渲染语言控件（见 account-sections.tsx），该组用例只在多语言开启时成立
describe.skipIf(!templateConfig.i18n.enabled)('account language preference', () => {
  it.each([
    { locale: 'zh', expected: 'zh' },
    { locale: null, expected: null },
    { locale: 'removed', expected: null },
  ])('renders the selected language before hydration for $locale', ({ locale, expected }) => {
    const html = renderToStaticMarkup(
      <PreferencesSection user={{ ...user, locale }} locales={['en', 'zh']} />,
    )
    const trigger = html.match(/<button[^>]*role="combobox"[^>]*>[\s\S]*?<\/button>/)?.[0]
    expect(html).toContain('for="locale"')
    expect(trigger).toContain('id="locale"')
    expect(trigger).toContain(expected ?? ACCOUNT_COPY.preferences.localeDefault)
  })
})

describe.runIf(!templateConfig.i18n.enabled)('account preferences without i18n', () => {
  it('does not render the language control', () => {
    const html = renderToStaticMarkup(
      <PreferencesSection user={{ ...user, locale: 'zh' }} locales={[baseLocale]} />,
    )
    expect(html).not.toContain('for="locale"')
    expect(html).not.toContain('id="locale"')
    expect(html).toContain('for="timezone"')
  })
})

describe('没有密码的账号', () => {
  const texts = (section: ReactElement) =>
    [
      ...new DOMParser()
        .parseFromString(renderToStaticMarkup(section), 'text/html')
        .querySelectorAll('p'),
    ].map((p) => p.textContent)
  const password = (passwordAvailable: boolean) =>
    texts(<PasswordSection user={user} hasPassword={false} {...{ passwordAvailable }} />)
  const twoFactor = (passwordAvailable: boolean) =>
    texts(<TwoFactorSection user={user} hasPassword={false} {...{ passwordAvailable }} />)

  it('只说没有设置密码，不猜登录方式；开着邮箱密码登录时才给设置入口', () => {
    expect(password(true)).toEqual([m.account_password_nopassword(), m.account_password_set()])
    expect(password(false)).toEqual([m.account_password_nopassword()])
  })

  it('两步验证：能设密码时引导先设置，没开邮箱密码登录时说明本站用不了', () => {
    expect(twoFactor(true)).toEqual([m.account_twofactor_needspassword()])
    expect(twoFactor(false)).toEqual([m.account_twofactor_passwordonly()])
  })
})

it('注册积分区块的底色、边框、标题与间距和其他区块一致', () => {
  const look = (html: string) => {
    const section = new DOMParser().parseFromString(html, 'text/html').querySelector('section')
    return [section?.className, section?.querySelector('h2')?.className]
  }
  expect(
    look(
      renderToStaticMarkup(
        <SignupBonusSection userId="user" email="" verified credits={10} received={10} />,
      ),
    ),
  ).toEqual(
    look(renderToStaticMarkup(<EmailVerificationSection user={user} callbackError={undefined} />)),
  )
})

it.each([undefined, { id: 'w', name: 'Acme' }])('删除区块由自己的标题命名：%o', (workspace) => {
  const html = renderToStaticMarkup(
    <DeletionSection
      accountUserId="user"
      supportEmail="support@example.com"
      {...(workspace && { workspace })}
    />,
  )
  const section = new DOMParser().parseFromString(html, 'text/html').querySelector('section')
  const id = section?.querySelector('h2')?.id
  expect(id).toBeTruthy()
  expect(section?.getAttribute('aria-labelledby')).toBe(id)
})

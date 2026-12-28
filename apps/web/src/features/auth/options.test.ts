import { defineTemplateConfig } from '@saas/config'
import { describe, expect, it } from 'vitest'
import type { PrerenderRules } from '../marketing/prerender.ts'
import { authUiOptions, pageAuthUiOptions, parseLastLoginMethod } from './options.ts'

const app = { name: 'Test', url: 'https://example.com', supportEmail: 'support@example.com' }
const credentials = {
  GOOGLE_CLIENT_ID: 'id',
  GOOGLE_CLIENT_SECRET: 'secret',
  GITHUB_CLIENT_ID: 'id',
  GITHUB_CLIENT_SECRET: 'secret',
  TURNSTILE_SITE_KEY: 'site-key',
}

describe('authUiOptions（登录页显示哪些入口）', () => {
  it('默认配置：邮箱密码、验证码、Google、GitHub，关闭魔法链接', () => {
    expect(authUiOptions(defineTemplateConfig({ app }), credentials)).toEqual({
      emailPassword: true,
      emailOtp: true,
      magicLink: false,
      oauth: ['google', 'github'],
      turnstileSiteKey: 'site-key',
    })
  })

  it('按模板配置开关各登录方式', () => {
    const config = defineTemplateConfig({
      app,
      auth: { emailPassword: false, emailOtp: false, magicLink: true, oauth: ['github'] },
    })
    expect(authUiOptions(config, credentials)).toMatchObject({
      emailPassword: false,
      emailOtp: false,
      magicLink: true,
      oauth: ['github'],
    })
  })

  it('缺少凭据的 OAuth 提供方不显示（服务端也不会注册它）', () => {
    const { GOOGLE_CLIENT_SECRET: _, ...env } = credentials
    expect(authUiOptions(defineTemplateConfig({ app }), env).oauth).toEqual(['github'])
  })

  it('关闭 Turnstile 时不下发 site key', () => {
    const config = defineTemplateConfig({ app, auth: { turnstile: false } })
    expect(authUiOptions(config, credentials).turnstileSiteKey).toBeNull()
  })
})

describe('pageAuthUiOptions（预渲染页与动态页各取什么）', () => {
  const rules: PrerenderRules = { prefixes: [], pricingPages: [], authPages: undefined }
  const cookie = 'better-auth.last_used_login_method=google'
  const page = (
    path: string,
    own: PrerenderRules | null,
    { auth = {}, env = credentials }: { auth?: object; env?: Partial<typeof credentials> } = {},
  ) =>
    pageAuthUiOptions(
      defineTemplateConfig({
        app,
        auth,
        i18n: { enabled: true, locales: ['en', 'zh'], defaultLocale: 'en' },
      }),
      env,
      { path, cookie },
      own,
    )

  it('预渲染页：按钮只看模板配置，没有凭据也显示，有示例凭据也不多出按钮；不带 Cookie 里的方式', () => {
    const { TURNSTILE_SITE_KEY } = credentials
    const options = {
      emailPassword: true,
      emailOtp: true,
      magicLink: false,
      oauth: ['google', 'github'],
      turnstileSiteKey: 'site-key',
    }
    for (const path of ['/login?error=x&redirect=%2Fapp', '/zh/login', '/register'])
      expect(page(path, rules, { env: { TURNSTILE_SITE_KEY } })).toEqual(options)
    expect(page('/login', rules, { auth: { oauth: ['github'] } }).oauth).toEqual(['github'])
    expect(page('/login', rules, { auth: { oauth: [] } }).oauth).toEqual([])
    expect(page('/login', rules, { auth: { turnstile: false } }).turnstileSiteKey).toBeNull()
  })

  it('不在清单里的页面与自托管：按运行时凭据显示，并带上 Cookie 里的方式', () => {
    const { GITHUB_CLIENT_SECRET: _, ...env } = credentials
    const dynamic = { oauth: ['google'], lastMethod: 'google' }
    expect(page('/login', null, { env })).toMatchObject(dynamic)
    expect(page('/login', { ...rules, authPages: [] }, { env })).toMatchObject(dynamic)
    const own = { ...rules, authPages: ['/login'] }
    expect(page('/zh/login', own, { env })).toMatchObject(dynamic)
    expect(page('/login', own, { env })).not.toHaveProperty('lastMethod')
  })
})

describe('parseLastLoginMethod', () => {
  it('只接受已知方式名，其余按无记录处理', () => {
    expect(parseLastLoginMethod('a=1; better-auth.last_used_login_method=google')).toBe('google')
    expect(parseLastLoginMethod('better-auth.last_used_login_method=email-otp')).toBe('email-otp')
    expect(parseLastLoginMethod('better-auth.last_used_login_method=%3Cscript%3E')).toBeNull()
    expect(parseLastLoginMethod('other=email')).toBeNull()
    expect(parseLastLoginMethod('better-auth.last_used_login_method=%')).toBeNull()
    expect(parseLastLoginMethod(null)).toBeNull()
  })
})

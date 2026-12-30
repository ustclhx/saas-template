import { describe, expect, it } from 'vitest'
import { baseLocale, type Locale, locales } from '../../paraglide/runtime.js'
import { languageQuery } from './language-query.ts'
import { invitationHref } from './login-href.ts'

const ID = '01900000-0000-7000-8000-000000000001'
const params = (search: string, locale: Locale = baseLocale) =>
  Object.fromEntries(new URLSearchParams(languageQuery(search, locale)))

describe('认证页面切换语言时带的参数', () => {
  it('邀请换成新语言的地址，邀请页带着自己的编号', () => {
    for (const from of locales)
      for (const to of locales) {
        const search = `?redirect=${encodeURIComponent(invitationHref(from, ID))}`
        expect(params(search, to)).toEqual({ redirect: invitationHref(to, ID) })
      }
    expect(languageQuery(`?id=${ID}`, baseLocale)).toBe(`?id=${ID}`)
  })

  it('重置密码的令牌与其他参数不带，邀请照带', () => {
    const page = invitationHref(baseLocale, ID)
    const invited = `redirect=${encodeURIComponent(page)}`
    expect(params(`?token=SECRET&${invited}&utm_source=x`)).toEqual({ redirect: page })
    expect(languageQuery('?token=SECRET', baseLocale)).toBe('')
    expect(languageQuery('', baseLocale)).toBe('')
  })

  it('错误码照带，写法不对的换成 UNKNOWN，不原样抄进新地址', () => {
    expect(params('?error=TOKEN_EXPIRED')).toEqual({ error: 'TOKEN_EXPIRED' })
    for (const error of ['a b', 'token=SECRET', 'x'.repeat(65), '<script>'])
      expect(params(`?error=${encodeURIComponent(error)}`)).toEqual({ error: 'UNKNOWN' })
  })

  it('不合格的回跳与编号不带', () => {
    for (const redirect of [
      '/app/u-1',
      `https://evil.example/accept-invitation?id=${ID}`,
      `//evil.example/accept-invitation?id=${ID}`,
      `/accept-invitation?id=${ID}&next=/app`,
      `/accept-invitation?id=${ID}#x`,
      '/reset-password?token=SECRET',
    ])
      expect(languageQuery(`?redirect=${encodeURIComponent(redirect)}`, baseLocale)).toBe('')
    expect(languageQuery('?id=SECRET', baseLocale)).toBe('')
  })
})

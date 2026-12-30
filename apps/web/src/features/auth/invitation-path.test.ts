import { describe, expect, it } from 'vitest'
import { baseLocale, locales } from '../../paraglide/runtime.js'
import { invitationPath } from './invitation-path.ts'
import { loginHref } from './login-href.ts'

describe('invitationPath', () => {
  it('打开收件人语言的页面；没注册或语言不在本站时用默认语言', () => {
    for (const locale of locales)
      expect(invitationPath(locale)).toBe(loginHref(locale, '/accept-invitation'))
    for (const locale of [null, 'xx'])
      expect(invitationPath(locale)).toBe(loginHref(baseLocale, '/accept-invitation'))
  })
})

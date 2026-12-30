import { baseLocale, locales } from '../../paraglide/runtime.js'
import { preferredLocale } from '../i18n/browser-locale.ts'
import { loginHref } from './login-href.ts'

/** 接受邀请页面的站内路径，与邮件用同一种语言：收件人还没注册或语言不在本站时用默认语言的页面 */
export function invitationPath(locale: string | null): string {
  const language = preferredLocale(locale ? [locale] : [], locales) ?? baseLocale
  return loginHref(language, '/accept-invitation')
}

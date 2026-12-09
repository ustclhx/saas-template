import { describe, expect, it } from 'vitest'
import {
  adminLocaleCookie,
  adminLocaleFromAcceptLanguage,
  resolveAdminLocale,
  savedAdminLocale,
} from './admin-locale.ts'

const headers = (init: Record<string, string>) => new Headers(init)

describe('后台语言解析', () => {
  it('Accept-Language 按权重取第一个中文或英文，中文任何变体都用中文', () => {
    expect(adminLocaleFromAcceptLanguage('zh-TW,zh;q=0.9')).toBe('zh')
    expect(adminLocaleFromAcceptLanguage('zh-Hant-HK')).toBe('zh')
    expect(adminLocaleFromAcceptLanguage('fr-FR,en;q=0.5')).toBe('en')
    expect(adminLocaleFromAcceptLanguage('en;q=0.5, zh-CN;q=0.8')).toBe('zh')
    expect(adminLocaleFromAcceptLanguage('ja')).toBeUndefined()
  })

  it('跳过权重为 0 和权重写错的语言', () => {
    expect(adminLocaleFromAcceptLanguage('ja,zh;q=0')).toBeUndefined()
    expect(adminLocaleFromAcceptLanguage('zh;q=0, en;q=0.1')).toBe('en')
    expect(adminLocaleFromAcceptLanguage('zh;q=abc,en')).toBe('en')
    expect(adminLocaleFromAcceptLanguage('*;q=0.5')).toBeUndefined()
  })

  it('权重按 RFC 9110 §12.4.2 校验：0 到 1、最多 3 位小数，其他写法当作无效', () => {
    expect(adminLocaleFromAcceptLanguage('zh;q=1e0,en;q=0.9')).toBe('en')
    expect(adminLocaleFromAcceptLanguage('zh;q=0x1,en;q=0.9')).toBe('en')
    expect(adminLocaleFromAcceptLanguage('zh;q=.9,en;q=0.5')).toBe('en')
    expect(adminLocaleFromAcceptLanguage('zh;q=0.9999,en;q=0.5')).toBe('en')
    expect(adminLocaleFromAcceptLanguage('zh;q=1.5,en;q=0.5')).toBe('en')
    expect(adminLocaleFromAcceptLanguage('en;q=0.5,zh;q=1.000')).toBe('zh')
    expect(adminLocaleFromAcceptLanguage('en;q=0.5,zh;q=0.6')).toBe('zh')
    expect(adminLocaleFromAcceptLanguage('en;q=0.,zh;q=0.001')).toBe('zh')
  })

  it('只认已保存的有效选择', () => {
    expect(savedAdminLocale('a=1; admin_locale=zh')).toBe('zh')
    expect(savedAdminLocale('admin_locale=fr')).toBeUndefined()
    expect(savedAdminLocale('')).toBeUndefined()
  })

  it('Cookie（管理员主动选择）优先，无效值忽略，最后回落英文', () => {
    expect(
      resolveAdminLocale(headers({ cookie: 'a=1; admin_locale=en', 'accept-language': 'zh-CN' })),
    ).toBe('en')
    expect(
      resolveAdminLocale(headers({ cookie: 'admin_locale=fr', 'accept-language': 'zh-CN' })),
    ).toBe('zh')
    expect(resolveAdminLocale(headers({ 'accept-language': 'ja,zh;q=0' }))).toBe('en')
    expect(resolveAdminLocale(headers({}))).toBe('en')
  })

  it('选择时写的 Cookie 全站路径、一年多有效、HTTPS 下加 Secure', () => {
    expect(adminLocaleCookie('zh', true)).toBe(
      'admin_locale=zh; Path=/; Max-Age=34560000; SameSite=Lax; Secure',
    )
    expect(adminLocaleCookie('en', false)).not.toContain('Secure')
  })
})

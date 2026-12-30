import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { baseLocale, overwriteGetLocale } from '../../paraglide/runtime.js'
import { templateConfig } from '../../server/template-config.ts'
import { NOT_FOUND_PATH } from '../admin/gate.ts'
import { APP_AREA_PREFIXES, isAppAreaPath } from './app-area.ts'
import { gateLocaleRequest } from './gate.ts'
import { localePrefix } from './locale-url.ts'
import { localeRewrite } from './routing.ts'
import { otherLocale as other } from './test-locales.ts'

const otherLocale = other ?? baseLocale
const enabled = templateConfig.i18n.enabled

const origin = 'https://example.com'
const url = (path: string) => new URL(path, origin)
const gated = (path: string) => new URL(gateLocaleRequest(new Request(url(path))).url).pathname
const input = (path: string) => new URL(String(localeRewrite.input({ url: url(path) }))).pathname
const output = (path: string) => new URL(String(localeRewrite.output({ url: url(path) }))).pathname

describe('语言路由（默认语言与其他配置语言）', () => {
  beforeEach(() => overwriteGetLocale(() => baseLocale))
  afterEach(() => overwriteGetLocale(() => baseLocale))

  it('默认语言无前缀：路由器看到的就是原地址，生成的链接也不加前缀', () => {
    expect(gated('/pricing')).toBe('/pricing')
    expect(input('/pricing')).toBe('/pricing')
    expect(output('/pricing')).toBe('/pricing')
  })

  it('其他配置语言：去掉语言前缀后交给路由器，生成链接时按当前语言加回前缀', () => {
    expect(gated(`/${otherLocale}/pricing`)).toBe(
      enabled ? `/${otherLocale}/pricing` : NOT_FOUND_PATH,
    )
    expect(input(`/${otherLocale}/pricing`)).toBe(enabled ? '/pricing' : `/${otherLocale}/pricing`)
    expect(input(`/${otherLocale}`)).toBe(enabled ? '/' : `/${otherLocale}`)
    overwriteGetLocale(() => otherLocale)
    expect(output('/pricing')).toBe(enabled ? `/${otherLocale}/pricing` : '/pricing')
  })

  it('配置语言前缀在单语言模式全部拒绝，语言改写保留原 URL', () => {
    for (const locale of templateConfig.i18n.locales) {
      const path = `/${locale}/pricing`
      expect(gated(path)).toBe(enabled ? path : NOT_FOUND_PATH)
      if (!enabled) {
        expect(input(path)).toBe(path)
        expect(output(path)).toBe(path)
      }
    }
  })

  it('未配置的前缀保持原样，由路由器按不存在的页面返回 404', () => {
    expect(gated('/fr/pricing')).toBe('/fr/pricing')
    expect(input('/fr/pricing')).toBe('/fr/pricing')
  })

  it('应用区不加语言前缀：带前缀访问改写到 404，链接也不加前缀', () => {
    // 保留规范写法的语言前缀，404 页面用地址里的语言
    for (const path of ['/app', '/app/acme', '/account', '/admin', '/api/health'])
      expect(gated(`/${localePrefix(otherLocale)}${path}`)).toBe(
        enabled ? `/${localePrefix(otherLocale)}${NOT_FOUND_PATH}` : NOT_FOUND_PATH,
      )
    expect(gated('/en/admin')).toBe(NOT_FOUND_PATH)
    // 前缀忽略大小写，直接 404，不先经过大小写 301
    expect(gated('/ZH/app')).toBe(NOT_FOUND_PATH)
    expect(gated('/En/account')).toBe(NOT_FOUND_PATH)
    expect(gated('/app')).toBe('/app')
    expect(gated('/zh/apple')).toBe(enabled ? '/zh/apple' : NOT_FOUND_PATH)
    overwriteGetLocale(() => otherLocale)
    expect(output('/app/acme')).toBe('/app/acme')
    expect(output('/api/health')).toBe('/api/health')
  })

  it('带前缀的应用区地址：浏览器里的路由器也不去掉前缀，不会渲染出应用区页面，地址也不改', () => {
    for (const locale of templateConfig.i18n.locales)
      for (const area of APP_AREA_PREFIXES)
        for (const path of [`/${locale}${area}`, `/${locale}${area}/nested`]) {
          expect(isAppAreaPath(input(path)), path).toBe(false)
          for (const current of [baseLocale, otherLocale] as const) {
            overwriteGetLocale(() => current)
            expect(output(path), path).toBe(path)
          }
        }
  })
})

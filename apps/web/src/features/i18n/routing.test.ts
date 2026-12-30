import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  baseLocale,
  getLocale,
  getServerAsyncLocalStorage,
  overwriteGetLocale,
} from '../../paraglide/runtime.js'
import { templateConfig } from '../../server/template-config.ts'
import { APP_AREA_PREFIXES, NOT_FOUND_PATH, prefixedAppAreaLocale } from './app-area.ts'
import { gateLocaleRequest } from './gate.ts'
import { localePrefix } from './locale-url.ts'
import { localizeRequest } from './request.server.ts'
import { installMissingPageLocale, localeRewrite } from './routing.ts'
import { otherLocale as other } from './test-locales.ts'

const otherLocale = other ?? baseLocale
const enabled = templateConfig.i18n.enabled

const origin = 'https://example.com'
// 直接拼接：以 `//` 开头的路径不能当成域名
const url = (path: string) => new URL(origin + path)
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
    for (const path of ['/app', '/app/acme', '/account', '/admin', '/api/health', '/zh/apple'])
      expect(gated(path)).toBe(path.startsWith('/zh') && !enabled ? NOT_FOUND_PATH : path)
    overwriteGetLocale(() => otherLocale)
    expect(output('/app/acme')).toBe('/app/acme')
    expect(output('/api/health')).toBe('/api/health')
  })

  // 路由器匹配前会解一次编码、不分大小写、合并斜杠，这些写法都能打开应用区页面
  const variants = (prefix: string) => {
    const encoded = `%${prefix.charCodeAt(0).toString(16)}${prefix.slice(1)}`
    return [
      ...APP_AREA_PREFIXES.flatMap((area) => [`/${prefix}${area}`, `/${prefix}${area}/nested`]),
      `/${prefix}/account/`,
      `/${prefix}/Account`,
      `/${prefix}/%61ccount`,
      `/${prefix}/%41CCOUNT/x`,
      `/${prefix}//account`,
      `//${prefix}/account`,
      `/${prefix}/acc%00ount`,
      `/${encoded}/account`,
      `/${prefix.toUpperCase()}/account`,
      `/${prefix.toUpperCase()}//%61pp/%E4%B8%AD`,
      // 后面的段解不开不影响
      `/${prefix}/account/%ZZ`,
    ]
  }

  it('带前缀的应用区地址，各种写法都直接 404：用前缀的语言，不进应用区，生成的地址与原地址相同', () => {
    if (!enabled) return
    for (const locale of templateConfig.i18n.locales)
      for (const path of variants(localePrefix(locale))) {
        const address = new URL(origin + path).pathname
        expect(gated(address), path).toBe(
          locale === baseLocale ? NOT_FOUND_PATH : `/${localePrefix(locale)}${NOT_FOUND_PATH}`,
        )
        const inside = input(address)
        expect(inside.startsWith(`${NOT_FOUND_PATH}/`), path).toBe(true)
        for (const current of [baseLocale, otherLocale] as const) {
          overwriteGetLocale(() => current)
          expect(output(inside), path).toBe(address)
          // 路由器在两步之间会解一次编码
          expect(output(decodeURI(inside.replaceAll('%25', '%2525'))), path).toBe(address)
        }
      }
  })

  it('解不开的编码按原样处理；相近的正常地址不受影响', () => {
    const prefix = localePrefix(otherLocale)
    for (const path of [
      `/${prefix}/acc%ZZount`,
      `/%ZZ/account`,
      `/${prefix}/%2561ccount`,
      `/${prefix}%2Faccount`,
      `/${prefix}/accounts`,
      `/${prefix}/login`,
      '/Account',
      '/_serverFn/abc',
      '/fr/account',
    ]) {
      expect(prefixedAppAreaLocale(path, templateConfig.i18n.locales), path).toBeUndefined()
      expect(input(path).startsWith(NOT_FOUND_PATH), path).toBe(false)
      if (enabled) expect(gated(path), path).toBe(path)
    }
    // 访客自己输入的内部地址只当普通的不存在页面
    expect(output(`${NOT_FOUND_PATH}/%2Fpricing`)).toBe(`${NOT_FOUND_PATH}/%2Fpricing`)
    expect(output(`${NOT_FOUND_PATH}/%ZZ`)).toBe(`${NOT_FOUND_PATH}/%ZZ`)
  })

  it('站点默认语言与全局不同：两种语言的前缀都直接 404，服务端与浏览器取到同一种语言', async () => {
    if (!enabled) return
    const { sites } = templateConfig.seo.linking
    const before = [...sites]
    ;(sites as unknown[]).splice(0, sites.length, {
      locales: [...templateConfig.i18n.locales],
      hosts: ['example.com'],
      defaultLocale: otherLocale,
    })
    const location = { pathname: '/', href: `${origin}/` }
    vi.stubGlobal('window', { location })
    try {
      installMissingPageLocale()
      for (const locale of templateConfig.i18n.locales)
        for (const path of variants(localePrefix(locale))) {
          const { pathname, href } = new URL(`${origin}${path}?x=1`)
          const handled: string[] = []
          const response = await localizeRequest(
            gateLocaleRequest(new Request(href, { headers: { 'sec-fetch-dest': 'document' } })),
            {} as Parameters<typeof localizeRequest>[1],
            () => {
              handled.push(getServerAsyncLocalStorage()?.getStore()?.locale ?? '')
              return new Response()
            },
          )
          expect(response.status, path).toBe(200)
          expect(handled, path).toEqual([locale])
          Object.assign(location, { pathname, href })
          expect(getLocale(), path).toBe(locale)
        }
      // 离开后照旧
      Object.assign(location, { pathname: '/pricing', href: `${origin}/pricing` })
      expect(getLocale()).toBe(baseLocale)
    } finally {
      vi.unstubAllGlobals()
      ;(sites as unknown[]).splice(0, sites.length, ...before)
    }
  })
})

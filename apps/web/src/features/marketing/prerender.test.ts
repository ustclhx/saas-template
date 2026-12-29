import { describe, expect, it } from 'vitest'
import { templateConfig } from '../../server/template-config.ts'
import { localeRedirect, requestLocaleRouting } from '../i18n/locale-url.ts'
import {
  isPrerenderedAuthPage,
  isPrerenderedPath,
  type PrerenderConfig,
  type PrerenderRules,
  prerenderEntryPages,
  prerenderedAuthPages,
  prerenderRules,
} from './prerender.ts'

const locales = ['en', 'zh']
const config = {
  marketing: { enabled: true },
  i18n: { enabled: true, locales, defaultLocale: 'en' },
  seo: { linking: { sites: [] } },
}
// 固定规则：项目改了 PRERENDERED_PREFIXES 或写了自己的清单时，这里的断言不变
const rules: PrerenderRules = {
  prefixes: ['/blog', '/legal', '/docs', '/guides'],
  authPages: [],
}
const withoutMarketing = { ...config, marketing: { enabled: false } }

describe('预渲染范围（tasks.md 3.1、3.3）', () => {
  it('首页、博客、法律页与文档在各语言下都预渲染', () => {
    for (const path of ['/', '/zh', '/zh/', '/blog', '/blog/welcome', '/zh/blog/tags/guide']) {
      expect(isPrerenderedPath(path, locales, config, rules), path).toBe(true)
    }
    for (const path of ['/legal/refund', '/zh/legal/privacy', '/docs', '/zh/docs/configuration']) {
      expect(isPrerenderedPath(path, locales, config, rules), path).toBe(true)
    }
  })

  it('依赖数据库或会话的页面不预渲染', () => {
    for (const path of ['/login', '/app', '/blogger', '/pricings', '/fr/blog', '/fr/pricing']) {
      expect(isPrerenderedPath(path, locales, config, rules), path).toBe(false)
    }
  })

  it('入口为各语言首页：默认语言无前缀；关闭营销页时为空', () => {
    expect(prerenderEntryPages(locales, 'en', config, rules)).toEqual([
      { path: '/' },
      { path: '/zh' },
    ])
    expect(prerenderEntryPages(locales, 'en', withoutMarketing, rules)).toEqual([])
  })

  it('定价页各语言都由服务端直出，不预渲染：静态页里没有价格，不执行脚本的爬虫看不到', () => {
    const { i18n } = templateConfig
    const pages = i18n.locales.flatMap((locale) => ['/pricing', `/${locale.toLowerCase()}/pricing`])
    const entries = prerenderEntryPages(i18n.locales, i18n.defaultLocale, templateConfig)
    for (const page of pages) {
      expect(isPrerenderedPath(page, i18n.locales, templateConfig), page).toBe(false)
      expect(entries, page).not.toContainEqual({ path: page })
    }
  })
})

describe('登录类页面的预渲染范围（add-front-worker 1.6）', () => {
  const all = { ...rules, authPages: undefined }
  const entries = (own: PrerenderRules, target = config) =>
    prerenderEntryPages(locales, 'en', target, own)
      .map(({ path }) => path)
      .filter((path) => /login|register|forgot/.test(path))
  const prerendered = (path: string, own: PrerenderRules) =>
    isPrerenderedPath(path, locales, config, own)

  it('默认三个页面按启用的语言各一份；带参数的链接不单独抓取，带令牌的页面不生成', () => {
    const pages = [
      '/login',
      '/register',
      '/forgot-password',
      '/zh/login',
      '/zh/register',
      '/zh/forgot-password',
    ]
    expect(entries(all)).toEqual(pages)
    for (const page of pages) expect(prerendered(page, all), page).toBe(true)
    for (const path of [
      '/login?redirect=%2Fgallery%2Fa',
      '/zh/login?error=access_denied',
      '/reset-password',
      '/verify-email',
      '/accept-invitation',
      '/logins',
      '/fr/login',
    ])
      expect(prerendered(path, all), path).toBe(false)
  })

  it('项目清单：只留一部分、按站点分目录、全部动态；关闭营销页时都不生成', () => {
    const own = { ...rules, authPages: ['/login', '/east/login'] }
    expect(entries(own)).toEqual(['/login', '/east/login'])
    expect(['/east/login', '/zh/login', '/register'].map((path) => prerendered(path, own))).toEqual(
      [true, false, false],
    )
    const listed = (path: string) => isPrerenderedAuthPage(path, locales, 'en', config, own)
    // 页面取数按访客看到的完整地址判断，参数不影响
    expect(['/login?error=x', '/east/login/', '/zh/login'].map(listed)).toEqual([true, true, false])
    expect(entries({ ...rules, authPages: [] })).toEqual([])
    expect(prerendered('/login', { ...rules, authPages: [] })).toBe(false)
    expect(entries(all, withoutMarketing)).toEqual([])
    expect(isPrerenderedAuthPage('/login', locales, 'en', withoutMarketing, all)).toBe(false)
  })

  it('自托管构建一份都不生成，其余页面与 Cloudflare 相同', () => {
    const node = prerenderRules('node')
    expect(prerenderedAuthPages(locales, 'en', config, node)).toEqual([])
    for (const path of ['/login', '/zh/register']) expect(prerendered(path, node)).toBe(false)
    expect({ ...node, authPages: null }).toEqual({
      ...prerenderRules('cloudflare'),
      authPages: null,
    })
  })

  it('本项目清单里的路径写法正确，都在预渲染范围里', () => {
    const { i18n } = templateConfig
    for (const path of prerenderedAuthPages(i18n.locales, i18n.defaultLocale, templateConfig)) {
      expect(path).toMatch(/^(?:\/[a-z0-9-]+)+$/)
      expect(isPrerenderedPath(path, i18n.locales, templateConfig), path).toBe(true)
    }
  })
})

describe('多站点、各站默认语言不同（add-front-worker 整体审查）', () => {
  const west = { locales: ['en'], hosts: ['west.example'] }
  const east = { locales: ['zh'], hosts: ['east.example'], defaultLocale: 'zh' }
  const withSites = (...sites: PrerenderConfig['seo']['linking']['sites']) => ({
    ...config,
    seo: { linking: { sites } },
  })
  const defaults: PrerenderRules = { ...rules, authPages: undefined }
  const generated = (target: PrerenderConfig, own = defaults) =>
    prerenderedAuthPages(locales, 'en', target, own)

  /** 前置先找静态页，找不到才交给主 Worker 做跳转 */
  const visit = (target: PrerenderConfig, address: string) => {
    const url = new URL(address)
    if (isPrerenderedPath(url.pathname, locales, target, defaults)) return '静态页'
    const routing = requestLocaleRouting(url, target.i18n, target.seo.linking.sites)
    return localeRedirect(new Request(url), routing)?.headers.get('location') ?? '动态页'
  }

  it('同一套餐、两个域名默认语言不同：跳转结果与 0.27.1 一致，不会先拿到另一站语言的静态页', () => {
    const target = withSites(west, east)
    for (const page of ['/pricing', '/login', '/register', '/forgot-password']) {
      expect(visit(target, `https://east.example/zh${page}`), page).toBe(page)
      expect(visit(target, `https://east.example${page}`), page).toBe('动态页')
      expect(visit(target, `https://west.example/en${page}`), page).toBe(page)
      expect(visit(target, `https://west.example${page}`), page).toBe('动态页')
    }
    expect(generated(target)).toEqual([])
    // 本来就预渲染的页面不受影响
    expect(isPrerenderedPath('/zh/blog/welcome', locales, target, defaults)).toBe(true)
    expect(prerenderEntryPages(locales, 'en', target, defaults)).toEqual([
      { path: '/' },
      { path: '/zh' },
    ])
  })

  it('站点所有语言都带前缀、只写了预览域名：地址规则同样不同，保持动态', () => {
    expect(generated(withSites(west, { ...east, defaultLocale: null }))).toEqual([])
    expect(
      generated(withSites(west, { ...east, hosts: [], previewHost: 'east-preview.example' })),
    ).toEqual([])
  })

  it('没有按域名区分地址规则的照旧生成', () => {
    const all = generated(config)
    expect(all).toHaveLength(6)
    // 分组没有域名时不影响请求；只有一个站点且默认语言相同；关闭多语言时不按域名跳转
    expect(generated(withSites(west, { ...east, hosts: [] }))).toEqual(all)
    expect(generated(withSites({ ...west, locales }))).toEqual(all)
    const single = withSites(west, east)
    expect(generated({ ...single, i18n: { ...single.i18n, enabled: false } })).toEqual(all)
  })

  it('项目明确写了清单的按清单', () => {
    const own = { ...rules, authPages: ['/east/login'] }
    expect(generated(withSites(west, east), own)).toEqual(['/east/login'])
    expect(isPrerenderedPath('/east/login', locales, withSites(west, east), own)).toBe(true)
  })
})

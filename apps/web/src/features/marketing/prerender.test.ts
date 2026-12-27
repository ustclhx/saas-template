import { describe, expect, it } from 'vitest'
import { templateConfig } from '../../server/template-config.ts'
import {
  isPrerenderedAuthPage,
  isPrerenderedPath,
  isPrerenderedPricingPage,
  isPricingPrerendered,
  type PrerenderRules,
  prerenderEntryPages,
  prerenderedAuthPages,
  prerenderedPricingPages,
  prerenderRules,
} from './prerender.ts'

const locales = ['en', 'zh']
const config = { marketing: { enabled: true }, billing: { enabled: true } }
// 固定规则：项目从 PRERENDERED_PREFIXES 去掉 /pricing 或写了自己的清单时，这里的断言不变
const rules: PrerenderRules = {
  prefixes: ['/pricing', '/blog', '/legal', '/docs', '/guides'],
  pricingPages: undefined,
  authPages: [],
}
const withoutBilling = { ...config, billing: { enabled: false } }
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

  it('定价页在各语言下都预渲染；关闭计费或营销页时不生成', () => {
    for (const path of ['/pricing', '/zh/pricing', '/pricing?ref=x']) {
      expect(isPrerenderedPath(path, locales, config, rules), path).toBe(true)
      expect(isPrerenderedPath(path, locales, withoutBilling, rules), path).toBe(false)
      expect(isPrerenderedPath(path, locales, withoutMarketing, rules), path).toBe(false)
    }
    expect(isPricingPrerendered(config, rules)).toBe(true)
    expect(isPricingPrerendered(withoutBilling, rules)).toBe(false)
    expect(isPricingPrerendered(withoutMarketing, rules)).toBe(false)
  })

  it('入口为各语言首页与定价页：默认语言无前缀；关闭计费时没有定价页，关闭营销页时为空', () => {
    expect(prerenderEntryPages(locales, 'en', config, rules)).toEqual([
      { path: '/' },
      { path: '/zh' },
      { path: '/pricing' },
      { path: '/zh/pricing' },
    ])
    expect(prerenderEntryPages(locales, 'en', withoutBilling, rules)).toEqual([
      { path: '/' },
      { path: '/zh' },
    ])
    expect(prerenderEntryPages(locales, 'en', withoutMarketing, rules)).toEqual([])
  })

  it('去掉 /pricing 的项目保持动态：没有定价页入口，各语言都不预渲染', () => {
    const dynamic = { ...rules, prefixes: ['/blog'] }
    expect(isPricingPrerendered(config, dynamic)).toBe(false)
    expect(prerenderedPricingPages(locales, 'en', config, dynamic)).toEqual([])
    for (const path of ['/pricing', '/zh/pricing'])
      expect(isPrerenderedPath(path, locales, config, dynamic), path).toBe(false)
  })

  it('项目自有清单取代默认清单：入口与范围只认清单里的路径，关闭计费时同样不生成', () => {
    const own = { ...rules, pricingPages: ['/west/pricing', '/east/plans'] }
    expect(prerenderEntryPages(locales, 'en', config, own)).toEqual([
      { path: '/' },
      { path: '/zh' },
      { path: '/west/pricing' },
      { path: '/east/plans' },
    ])
    expect(isPrerenderedPath('/east/plans?ref=x', locales, config, own)).toBe(true)
    expect(isPrerenderedPath('/zh/pricing', locales, config, own)).toBe(false)
    expect(isPrerenderedPath('/east/plans', locales, withoutBilling, own)).toBe(false)
    expect(isPricingPrerendered(config, { ...rules, pricingPages: [] })).toBe(false)
  })

  it('某一页在不在定价页清单里：全部、部分、没有预渲染，以及按站点分目录', () => {
    const listed = (path: string, own: PrerenderRules) =>
      isPrerenderedPricingPage(path, locales, 'en', config, own)
    const paths = [
      '/pricing?ref=x',
      '/zh/pricing/',
      '/en/pricing',
      '/west/pricing',
      '/east/zh/plans',
    ]
    const cases: [PrerenderRules, boolean[]][] = [
      [rules, [true, true, false, false, false]],
      [{ ...rules, pricingPages: ['/pricing'] }, [true, false, false, false, false]],
      [{ ...rules, pricingPages: ['/east/zh/plans'] }, [false, false, false, false, true]],
      [{ ...rules, prefixes: [] }, [false, false, false, false, false]],
      [{ ...rules, pricingPages: [] }, [false, false, false, false, false]],
    ]
    for (const [own, expected] of cases)
      expect(paths.map((path) => listed(path, own))).toEqual(expected)
    expect(isPrerenderedPricingPage('/pricing', locales, 'en', withoutBilling, rules)).toBe(false)
  })

  it('本项目清单里的路径写法正确，都在预渲染范围里', () => {
    const { i18n } = templateConfig
    for (const path of prerenderedPricingPages(i18n.locales, i18n.defaultLocale, templateConfig)) {
      expect(path).toMatch(/^(?:\/[a-z0-9-]+)+$/)
      expect(isPrerenderedPath(path, i18n.locales, templateConfig), path).toBe(true)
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

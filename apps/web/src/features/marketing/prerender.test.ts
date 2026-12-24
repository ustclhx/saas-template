import { describe, expect, it } from 'vitest'
import { isPrerenderedPath, isPricingPrerendered, prerenderEntryPages } from './prerender.ts'

const locales = ['en', 'zh']
const config = { marketing: { enabled: true }, billing: { enabled: true } }
const withoutBilling = { ...config, billing: { enabled: false } }
const withoutMarketing = { ...config, marketing: { enabled: false } }

describe('预渲染范围（tasks.md 3.1、3.3）', () => {
  it('首页、博客、法律页与文档在各语言下都预渲染', () => {
    for (const path of ['/', '/zh', '/zh/', '/blog', '/blog/welcome', '/zh/blog/tags/guide']) {
      expect(isPrerenderedPath(path, locales, config), path).toBe(true)
    }
    for (const path of ['/legal/refund', '/zh/legal/privacy', '/docs', '/zh/docs/configuration']) {
      expect(isPrerenderedPath(path, locales, config), path).toBe(true)
    }
  })

  it('依赖数据库或会话的页面不预渲染', () => {
    for (const path of ['/login', '/app', '/blogger', '/pricings', '/fr/blog', '/fr/pricing']) {
      expect(isPrerenderedPath(path, locales, config), path).toBe(false)
    }
  })

  it('定价页在各语言下都预渲染；关闭计费或营销页时不生成', () => {
    for (const path of ['/pricing', '/zh/pricing', '/pricing?ref=x']) {
      expect(isPrerenderedPath(path, locales, config), path).toBe(true)
      expect(isPrerenderedPath(path, locales, withoutBilling), path).toBe(false)
      expect(isPrerenderedPath(path, locales, withoutMarketing), path).toBe(false)
    }
    expect(isPricingPrerendered(config)).toBe(true)
    expect(isPricingPrerendered(withoutBilling)).toBe(false)
    expect(isPricingPrerendered(withoutMarketing)).toBe(false)
  })

  it('入口为各语言首页与定价页：默认语言无前缀；关闭计费时没有定价页，关闭营销页时为空', () => {
    expect(prerenderEntryPages(locales, 'en', config)).toEqual([
      { path: '/' },
      { path: '/pricing' },
      { path: '/zh' },
      { path: '/zh/pricing' },
    ])
    expect(prerenderEntryPages(locales, 'en', withoutBilling)).toEqual([
      { path: '/' },
      { path: '/zh' },
    ])
    expect(prerenderEntryPages(locales, 'en', withoutMarketing)).toEqual([])
  })
})

// @vitest-environment happy-dom
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router'
import { act, cleanup, render } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { inspectPricingHtml } from '../../../../../scripts/deploy/pricing-html.mjs'
import { m } from '../../paraglide/messages.js'
import { baseLocale, locales, overwriteGetLocale } from '../../paraglide/runtime.js'
import type { PricingPreview, PricingPreviewPrice } from './pricing-preview.ts'

const state = vi.hoisted(() => ({ marketing: { pricingPreview: true } }))
vi.mock('../../server/template-config.ts', async (original) => {
  const { templateConfig } = await original<typeof import('../../server/template-config.ts')>()
  Object.assign(state.marketing, templateConfig.marketing, { enabled: true, pricingPreview: true })
  return {
    templateConfig: {
      ...templateConfig,
      marketing: state.marketing,
      billing: { ...templateConfig.billing, enabled: false },
    },
  }
})
// 每次读取都按当前开关重新判断，用例才能来回切
vi.mock('./pricing-mode.ts', async () => {
  const { publicPricing } = await import('./public-pricing.ts')
  const { templateConfig } = await import('../../server/template-config.ts')
  return {
    get PRICING_MODE() {
      return publicPricing(templateConfig)
    },
  }
})
// 固定的内容：不随项目自己的预告价格变化
const preview = vi.hoisted(
  (): PricingPreview => ({
    currency: 'usd',
    plans: [
      { name: 'Free', price: { month: 0, year: 0 }, items: ['One'] },
      { name: 'Pro', price: { month: 1900, year: 19_000 }, items: ['Two'], highlighted: true },
      { name: 'Studio', price: { year: 12_000 }, items: ['Three'] },
      { name: 'Lifetime', price: { once: 24_950 }, items: ['Four'] },
    ],
  }),
)
vi.mock('./pricing-preview.project.ts', () => ({ PROJECT_PRICING_PREVIEW: preview }))
const load = vi.hoisted(() => vi.fn())
vi.mock('./pricing-loader.isomorphic.ts', () => ({ loadPricing: load }))
vi.mock('./pricing.functions.ts', () => ({ getMarketingPricing: load }))
// 页头、页脚与首页主按钮用真的；公告与悬浮入口有自己的数据与测试
vi.mock('./marketing-shell.tsx', () => ({
  MarketingShell: ({ children }: { children: ReactNode }) => (
    <>
      <SiteHeader />
      <Hero />
      {children}
      <SiteFooter />
    </>
  ),
}))
vi.mock('../theme/site-settings.tsx', () => ({ SiteSettings: () => null }))

import { Route } from '../../routes/pricing.tsx'
import { publicPages } from '../seo/pages.ts'
import { assertPricingPreview } from './pricing-preview.ts'
import { Hero } from './sections/hero.tsx'
import { SiteFooter } from './site-footer.tsx'
import { SiteHeader } from './site-header.tsx'

async function open() {
  const root = createRootRoute({
    component: Outlet,
    notFoundComponent: () => (
      <>
        <p>404</p>
        <SiteHeader />
        <Hero />
        <SiteFooter />
      </>
    ),
  })
  const page = Route.update({
    id: '/pricing',
    path: '/pricing',
    getParentRoute: () => root,
  } as never)
  const router = createRouter({
    routeTree: root.addChildren([page as never]),
    history: createMemoryHistory({ initialEntries: ['/pricing'] }),
  })
  await act(async () => {
    await router.load()
    render(<RouterProvider router={router as never} />)
  })
}
const pricingLinks = () => document.querySelectorAll('a[href="/pricing"]').length
const listed = () =>
  publicPages({ posts: [], legal: [], docs: [] }).filter(({ path }) => path === '/pricing').length

afterEach(() => {
  cleanup()
  state.marketing.pricingPreview = true
  overwriteGetLocale(() => baseLocale)
})

describe('只读的预告价格', () => {
  it('关闭时定价页是 404，页头、页脚、首页主按钮与公开页面清单里都没有它', async () => {
    state.marketing.pricingPreview = false
    await open()
    expect(document.body.textContent).toContain('404')
    expect([pricingLinks(), listed()]).toEqual([0, 0])
    expect(document.body.textContent).not.toContain(m.marketing_hero_cta_secondary())
    expect(document.querySelector('[data-pricing-state]')).toBeNull()
  })

  it.each(locales)('开启时 %s 页面写出全部金额，没有购买入口与报价，不读目录', async (locale) => {
    overwriteGetLocale(() => locale)
    await open()
    const html = `<html lang="${locale}">${document.body.innerHTML}</html>`
    expect(inspectPricingHtml(html, locale, true)).toEqual({})
    const area = document.querySelector('[data-pricing-state]')
    expect(area?.getAttribute('data-pricing-amounts')).toBe(
      'USD 0.00,USD 19.00,USD 190.00,USD 120.00,USD 249.50',
    )
    expect(area?.textContent).toContain(m.pricing_preview_notice_title())
    expect(load).not.toHaveBeenCalled()
    expect(pricingLinks()).toBeGreaterThanOrEqual(3)
    expect(listed()).toBeGreaterThan(0)
  })

  it('打开开关而内容缺失或写错时停止构建，写明是哪一项', () => {
    const config = {
      marketing: { pricingPreview: true },
      i18n: { enabled: true, locales: ['en', 'zh'], defaultLocale: 'en' },
    }
    const check = (value: unknown) => () => assertPricingPreview(value as PricingPreview, config)
    const plan = (over: object) => ({
      currency: 'usd',
      plans: [{ name: 'Pro', price: { month: 1900 }, items: ['One'], ...over }],
    })
    expect(check(preview)).not.toThrow()
    expect(check(null)).toThrow(/还没有内容/)
    expect(check({ ...plan({}), currency: 'jpy' })).toThrow(/币种 jpy 用不了/)
    expect(check({ ...plan({}), currency: 'zzz' })).toThrow(/币种 zzz 不存在/)
    expect(check({ ...plan({}), currency: 'zar' })).not.toThrow()
    expect(check(plan({ name: { en: 'Pro' } }))).toThrow(/第 1 项缺少这些语言的文字：zh/)
    expect(check(plan({ price: { month: 19.5 } }))).toThrow(/第 1 项金额/)
    // @ts-expect-error 一次性价格与按月、按年混写，类型上就写不出来
    const mixed: PricingPreviewPrice = { once: 1900, month: 3800 }
    expect(check(plan({ price: mixed }))).toThrow(/第 1 项同时写了 once 和 month/)
    const [first] = plan({}).plans
    const named = (name: object) => ({ currency: 'usd', plans: [first, { ...first, name }] })
    expect(check(named({ en: 'Basic', zh: 'Pro' }))).toThrow(/第 2 项与第 1 项在 zh 里重名「Pro」/)
    expect(check(named({ en: 'Basic', zh: '团队版' }))).not.toThrow()
  })
})

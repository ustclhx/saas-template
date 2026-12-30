// @vitest-environment happy-dom
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router'
import { act, cleanup, render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { m } from '../../paraglide/messages.js'
import { baseLocale, locales, overwriteGetLocale } from '../../paraglide/runtime.js'
import { templateConfig } from '../../server/template-config.ts'

const pricing = vi.hoisted(() => ({
  load: vi.fn(),
  read: vi.fn(),
  kind: 'both' as 'both' | 'subscriptions' | 'packs',
}))
// 固定的套餐类型与目录：不随项目自己的配置变化
vi.mock('./pricing-kind.project.ts', () => ({
  get PROJECT_PRICING_KIND() {
    return pricing.kind
  },
}))
vi.mock('./pricing-loader.isomorphic.ts', () => ({ loadPricing: pricing.load }))
vi.mock('./pricing.functions.ts', () => ({ getMarketingPricing: pricing.read }))
// 营销页头页脚有自己的数据与测试
vi.mock('./marketing-shell.tsx', () => ({
  MarketingShell: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}))
vi.mock('../analytics/track.ts', () => ({ trackEvent: vi.fn() }))

import { inspectPricingHtml, offerPrices } from '../../../../../scripts/deploy/pricing-html.mjs'
import { Route } from '../../routes/pricing.tsx'
import { PRICING_POLL_MS } from './pricing-data.ts'
import { SNAPSHOT_RETRY_MS } from './pricing-live.ts'

const providers = [{ id: 'stripe', available: true }]
const features = {
  models: [],
  maxConcurrentTasks: 1,
  maxSeats: 1,
  storageGb: 1,
  publicApi: false,
  priorityQueue: false,
  watermark: false,
}
const plan = (key: string, type: 'subscription' | 'credit_pack') => ({
  id: key,
  key,
  name: key,
  type,
  credits: 1000,
  creditExpiryDays: null,
  features,
})
const price = (planId: string, interval: 'month' | 'year' | null, amount: number) => ({
  id: `${planId}-${interval}`,
  planId,
  provider: 'stripe',
  interval,
  amount,
  currency: 'USD',
  active: true,
  available: true,
})
const subscription = {
  plans: [plan('basic', 'subscription')],
  prices: [price('basic', 'month', 1900), price('basic', 'year', 19000)],
}
const pack = { plans: [plan('pack', 'credit_pack')], prices: [price('pack', null, 700)] }
const catalogs = {
  both: {
    plans: [...subscription.plans, ...pack.plans],
    prices: [...subscription.prices, ...pack.prices],
    providers,
  },
  subscriptions: { ...subscription, providers },
  packs: { ...pack, providers },
}
const snapshot = { plans: [], prices: [], providers, snapshot: true }
const retryTime = SNAPSHOT_RETRY_MS.reduce((sum, delay) => sum + delay, 0)

type Offer = { price: string }
let router: ReturnType<typeof createRouter>

async function openPricing() {
  const root = createRootRoute({
    loader: () => ({ appUrl: 'https://example.com' }),
    component: Outlet,
  })
  // 与 routeTree.gen.ts 的注册写法一致，挂到只含站点地址的根路由下
  const page = Route.update({
    id: '/pricing',
    path: '/pricing',
    getParentRoute: () => root,
  } as never)
  const home = createRoute({ getParentRoute: () => root, path: '/', component: () => null })
  router = createRouter({
    routeTree: root.addChildren([page as never, home]),
    history: createMemoryHistory({ initialEntries: ['/pricing'] }),
  })
  await act(async () => {
    await router.load()
    render(<RouterProvider router={router as never} />)
  })
}

const offers = () =>
  [...document.querySelectorAll('script[type="application/ld+json"]')]
    .map((script) => JSON.parse(script.textContent ?? '{}'))
    .filter((data) => 'offers' in data)
const empty = () => screen.queryByRole('heading', { name: m.pricing_page_empty_title() })
const area = () => document.querySelector('[data-pricing-state]')
const state = () => area()?.getAttribute('data-pricing-state')
const groups = () => area()?.querySelectorAll('section').length

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(Math, 'random').mockReturnValue(0.5)
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  overwriteGetLocale(() => baseLocale)
  pricing.kind = 'both'
  pricing.load.mockReset()
  pricing.read.mockReset()
})

// 关闭计费的项目没有定价页（路由 404）
describe.skipIf(!templateConfig.billing.enabled)('定价页：目录为空且未确认', () => {
  const starts = [
    ['浏览器里还没读到过目录', { ...snapshot, providers: [], unread: true }],
    ['服务端等不到正式目录（只有构建快照）', snapshot],
  ] as const
  const kinds = [
    ['both', 2, ['19.00', '190.00', '7.00']],
    ['subscriptions', 1, ['19.00', '190.00']],
    ['packs', 1, ['7.00']],
  ] as const
  it.each(
    starts.flatMap(([name, initial]) => kinds.map((kind) => [name, ...kind, initial] as const)),
  )(
    '%s，%s：显示加载骨架而不是空状态，读不到时显示重试，重试后显示金额与报价',
    async (_name, kind, count, prices, initial) => {
      pricing.kind = kind
      pricing.load.mockResolvedValue(initial)
      pricing.read.mockResolvedValue(snapshot)
      await openPricing()
      // 读屏状态区从头到尾是同一个元素，只换文字
      const status = area()?.querySelector('[role="status"]')
      expect(state()).toBe('loading')
      expect(status?.textContent).toBe(m.pricing_page_loading())
      expect(groups()).toBe(count)
      expect(empty()).toBeNull()
      expect(offers()).toEqual([])

      await act(() => vi.advanceTimersByTimeAsync(retryTime))
      expect(state()).toBe('unavailable')
      expect(status?.textContent).toContain(m.pricing_page_error_title())
      // 失败只由状态区播报一次
      expect(screen.queryByRole('alert')).toBeNull()
      expect(empty()).toBeNull()
      expect(offers()).toEqual([])

      const retry = screen.getByRole('button', { name: m.pricing_page_retry() })
      retry.focus()
      let finish: (value: unknown) => void = () => {}
      pricing.read.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)))
      await act(async () => retry.click())
      expect(state()).toBe('loading')
      expect(document.activeElement).toBe(area())

      await act(async () => {
        finish(catalogs[kind])
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(state()).toBe('ready')
      expect(area()?.querySelector('[role="status"]')).toBe(status)
      expect(status?.textContent).toBe(m.pricing_page_loaded())
      expect(offers().flatMap((data) => data.offers.map((offer: Offer) => offer.price))).toEqual(
        prices,
      )
      expect(area()?.textContent).toContain(kind === 'packs' ? '$7' : '$19')
    },
  )

  it.each([
    ['both', ['19.00', '190.00', '7.00']],
    ['subscriptions', ['19.00', '190.00']],
    ['packs', ['7.00']],
  ] as const)(
    '%s：目录随页面到达时，首屏就有全部价格，看得见的金额与报价一致，不用再读一次',
    async (kind, prices) => {
      pricing.kind = kind
      pricing.load.mockResolvedValue(catalogs[kind])
      await openPricing()
      const html = document.body.innerHTML
      expect(offerPrices(html)).toEqual(prices)
      // 发布后检查用同一个判断：年付价默认不展开，也要在页面文字里
      expect(inspectPricingHtml(`<html lang="${baseLocale}">${html}</html>`, baseLocale)).toEqual(
        {},
      )
      expect(pricing.read).not.toHaveBeenCalled()
    },
  )

  it.each(locales)('%s：只有年价的套餐，正文与报价是同一笔年价', async (locale) => {
    overwriteGetLocale(() => locale)
    pricing.load.mockResolvedValue({
      plans: subscription.plans,
      prices: [price('basic', 'year', 12000)],
      providers,
    })
    await openPricing()
    const html = `<html lang="${locale}">${document.body.innerHTML}</html>`
    expect(offerPrices(html)).toEqual(['120.00'])
    expect(inspectPricingHtml(html, locale)).toEqual({})
    expect(area()?.textContent).toContain(m.pricing_page_per_year())
    expect(area()?.textContent).not.toContain(m.pricing_page_price_unavailable())
  })

  it.each([
    ['没有公开套餐', []],
    ['只有免费套餐', [{ ...plan('free', 'subscription'), credits: 0 }]],
  ])('正式目录里%s：发布后检查认得出是还没建收费套餐', async (_name, plans) => {
    pricing.load.mockResolvedValue({ plans, prices: [], providers })
    await openPricing()
    expect(empty() !== null).toBe(plans.length === 0)
    const html = `<html lang="${baseLocale}">${document.body.innerHTML}</html>`
    expect(inspectPricingHtml(html, baseLocale)).toEqual({ empty: true })
  })

  it('应用打不开时：价格与报价照常，付费按钮不可点、没有去应用的链接；只是没配支付渠道时链接照旧', async () => {
    const closed = providers.map((provider) => ({ ...provider, available: false }))
    const paid = () => area()?.querySelectorAll('a[href="/app"]').length
    pricing.load.mockResolvedValue({ ...catalogs.both, providers: closed, purchaseClosed: true })
    await openPricing()
    expect(offerPrices(document.body.innerHTML)).toEqual(['19.00', '190.00', '7.00'])
    expect(area()?.textContent).toContain('$19')
    expect(area()?.textContent).toContain(m.pricing_page_payments_unavailable())
    expect(paid()).toBe(0)
    for (const label of [m.pricing_page_subscribe(), m.pricing_page_buy()])
      expect(screen.getByText(label, { selector: 'button' })).toHaveProperty('disabled', true)

    cleanup()
    pricing.load.mockResolvedValue({ ...catalogs.both, providers: closed })
    await openPricing()
    expect(paid()).toBe(2)
  })

  it('按小时重读后报价整份替换、状态区不重复播报；离开页面后不残留', async () => {
    pricing.load.mockResolvedValue(catalogs.subscriptions)
    await openPricing()
    const status = area()?.querySelector('[role="status"]')
    const changes: MutationRecord[] = []
    const observer = new MutationObserver((records) => changes.push(...records))
    if (status) observer.observe(status, { childList: true, characterData: true, subtree: true })
    pricing.read.mockResolvedValue({
      ...catalogs.subscriptions,
      prices: [price('basic', 'month', 2500)],
    })
    await act(() => vi.advanceTimersByTimeAsync(PRICING_POLL_MS))
    expect(offers()).toHaveLength(1)
    expect(offers()[0].offers.map((offer: Offer) => offer.price)).toEqual(['25.00'])
    expect(area()?.textContent).toContain('$25')
    expect([...changes, ...observer.takeRecords()]).toEqual([])
    observer.disconnect()

    await act(() => router.navigate({ to: '/' as never }))
    expect(area()).toBeNull()
    expect(offers()).toEqual([])
  })
})

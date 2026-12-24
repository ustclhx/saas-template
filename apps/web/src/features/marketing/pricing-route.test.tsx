// @vitest-environment happy-dom
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router'
import { act, cleanup, render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { examplePricingCatalog } from '../../../scripts/pricing-snapshot.ts'
import { m } from '../../paraglide/messages.js'
import { templateConfig } from '../../server/template-config.ts'

const pricing = vi.hoisted(() => ({ load: vi.fn(), read: vi.fn() }))
vi.mock('./pricing-loader.isomorphic.ts', () => ({ loadPricing: pricing.load }))
vi.mock('./pricing.functions.ts', () => ({ getMarketingPricing: pricing.read }))
// 营销页头页脚有自己的数据与测试
vi.mock('./marketing-shell.tsx', () => ({
  MarketingShell: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}))
vi.mock('../analytics/track.ts', () => ({ trackEvent: vi.fn() }))

import { Route } from '../../routes/pricing.tsx'
import { SNAPSHOT_RETRY_MS } from './pricing-live.ts'

const providers = [{ id: 'stripe', available: true }]
const catalog = { ...examplePricingCatalog(), providers }
const snapshot = { plans: [], prices: [], providers, snapshot: true }
const retryTime = SNAPSHOT_RETRY_MS.reduce((sum, delay) => sum + delay, 0)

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
  const router = createRouter({
    routeTree: root.addChildren([page as never]),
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
const skeleton = () => screen.queryByRole('status', { name: m.pricing_page_loading() })

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(Math, 'random').mockReturnValue(0.5)
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  pricing.load.mockReset()
  pricing.read.mockReset()
})

// 关闭计费的项目没有定价页（路由 404）
describe.skipIf(!templateConfig.billing.enabled)('定价页：目录为空且未确认', () => {
  it.each([
    ['预渲染的项目（还没读过目录）', { ...snapshot, providers: [], unread: true }],
    ['保持动态的项目（服务端只有构建快照）', snapshot],
  ])(
    '%s：显示两组加载骨架而不是空状态，读不到时显示重试，读到后显示金额与报价',
    async (_name, initial) => {
      pricing.load.mockResolvedValue(initial)
      pricing.read.mockResolvedValue(snapshot)
      await openPricing()
      expect(skeleton()?.querySelectorAll('section')).toHaveLength(2)
      expect(empty()).toBeNull()
      expect(offers()).toEqual([])

      await act(() => vi.advanceTimersByTimeAsync(retryTime))
      expect(skeleton()).toBeNull()
      expect(empty()).toBeNull()
      expect(offers()).toEqual([])
      const retry = screen.getByRole('button', { name: m.pricing_page_retry() })

      pricing.load.mockResolvedValue(catalog)
      await act(async () => {
        retry.click()
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(screen.getByRole('heading', { name: m.pricing_page_subscriptions() })).toBeTruthy()
      expect(screen.getByRole('heading', { name: m.pricing_page_packs() })).toBeTruthy()
      expect(document.body.textContent).toContain('$19')
      const pro = offers().find((data) => data.productID === 'pro')
      expect(pro.offers.map((offer: { price: string }) => offer.price)).toContain('19.00')
    },
  )
})

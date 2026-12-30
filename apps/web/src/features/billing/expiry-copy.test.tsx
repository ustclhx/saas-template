import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { m } from '../../paraglide/messages.js'
import { baseLocale, locales, overwriteGetLocale } from '../../paraglide/runtime.js'
import { groupPricingPlans, type PricingPlan, packExpiryDays } from '../marketing/pricing-data.ts'
import { PricingFacts } from '../marketing/pricing-frame.tsx'
import { PricingGroups } from '../marketing/pricing-page.tsx'
import { PackOption } from './billing-sections.tsx'
import {
  batchExpiry,
  billingPackExpiry,
  pricingPackExpiry,
  pricingPacksCopy,
} from './expiry-copy.ts'

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to }: { children: React.ReactNode; to: string }) => (
    <a href={to}>{children}</a>
  ),
}))
afterEach(() => overwriteGetLocale(() => baseLocale))

// 积分包有效期由套餐 creditExpiryDays 决定：有期限的积分包在实际渲染的定价页上必须显示期限、不出现「不过期」；
// 全部无期限才说「不过期」；有期限与无期限混在一起时，整体说明按最短期限说，不做统一的永久承诺。
const PERMANENCE =
  /never expire|don't expire|doesn't expire|do not expire|does not expire|永不过期|不会过期|长期有效|永久有效|不过期/i

const pack = (key: string, creditExpiryDays: number | null): PricingPlan => ({
  key,
  name: key,
  type: 'credit_pack',
  credits: 500,
  creditExpiryDays,
  features: {} as PricingPlan['features'],
  maxSeats: null,
  storageGb: null,
  prices: [{ interval: null, amount: 1000, currency: 'usd' }],
})
const page = (packs: PricingPlan[]) =>
  renderToStaticMarkup(
    <>
      <PricingFacts packExpiry={packExpiryDays(packs)} />
      <PricingGroups groups={groupPricingPlans(packs)} paymentsAvailable initialInterval="month" />
    </>,
  )
const text = (html: string) => html.replace(/<[^>]+>/g, ' ')

describe.each(locales)('定价页实际渲染的有效期说法（%s）', (locale) => {
  it('有期限的积分包：显示期限，整页没有「不过期」', () => {
    overwriteGetLocale(() => locale)
    for (const days of [1, 30, 365]) {
      const html = text(page([pack('limited', days)]))
      expect(html).toContain(m.pricing_page_pack_expiry({ count: days }))
      expect(html).not.toMatch(PERMANENCE)
    }
  })

  it('全部无期限：才说「不过期」', () => {
    overwriteGetLocale(() => locale)
    const html = text(page([pack('forever', null)]))
    expect(html).toContain(m.pricing_page_pack_permanent())
    expect(html).toContain(m.pricing_page_fact_pack_title())
  })

  it('有期限与无期限混在一起：各自按自己的有效期显示，整体说明不做永久承诺', () => {
    overwriteGetLocale(() => locale)
    const html = text(page([pack('limited', 30), pack('forever', null)]))
    expect(html).toContain(m.pricing_page_pack_expiry({ count: 30 }))
    expect(html).toContain(m.pricing_page_pack_permanent())
    expect(html).not.toContain(m.pricing_page_fact_pack_title())
    expect(html).not.toContain(m.pricing_page_packs_desc())
    expect(html).toContain(m.pricing_page_fact_pack_title_expiry())
  })
})

describe.each(locales)('其他页面的有效期取文案（%s）', (locale) => {
  it('账单页、用量页只在有效期为空时说「不过期」', () => {
    overwriteGetLocale(() => locale)
    expect(billingPackExpiry(30)).toBe(m.billing_page_pack_expiry({ count: 30 }))
    expect(billingPackExpiry(30)).not.toMatch(PERMANENCE)
    expect(billingPackExpiry(null)).toBe(m.billing_page_pack_permanent())
    expect(pricingPackExpiry(7)).not.toMatch(PERMANENCE)
    expect(Object.values(pricingPacksCopy(7)).join(' ')).not.toMatch(PERMANENCE)
    expect(batchExpiry('2030-01-01', () => 'Jan 1, 2030')).toBe('Jan 1, 2030')
    expect(batchExpiry(null, () => 'x')).toBe(m.usage_page_no_expiry())
  })
})

describe.each(locales)('账单页积分包购买行的实际渲染（%s）', (locale) => {
  const row = (creditExpiryDays: number | null) =>
    text(
      renderToStaticMarkup(
        <PackOption
          plan={{ name: 'Pack', credits: 500, creditExpiryDays }}
          price="$10"
          disabled={false}
          onBuy={() => {}}
        />,
      ),
    )

  it('有期限的套餐显示期限、不说「不过期」；无期限才说「不过期」', () => {
    overwriteGetLocale(() => locale)
    for (const days of [1, 30, 365]) {
      expect(row(days)).toContain(m.billing_page_pack_expiry({ count: days }))
      expect(row(days)).not.toMatch(PERMANENCE)
    }
    expect(row(null)).toContain(m.billing_page_pack_permanent())
  })
})

import { Alert, AlertDescription, AlertTitle } from '@saas/ui'
import { Clock } from '@saas/ui/icons'
import { m } from '../../paraglide/messages.js'
import { getLocale } from '../../paraglide/runtime.js'
import { localized } from './localized.ts'
import { MarketingShell } from './marketing-shell.tsx'
import { StaticPageBreadcrumb } from './page-links.tsx'
import { PricingHeading } from './pricing-frame.tsx'
import { PlanCard } from './pricing-page.tsx'
import { PROJECT_PRICING_PREVIEW } from './pricing-preview.project.ts'
import { type PricingPreviewPlan, previewAmounts } from './pricing-preview.ts'
import { formatPrice } from './sections/pricing.tsx'

/**
 * 没开收费时的只读定价页（openspec add-local-demo-mode）。套餐区里不放任何链接、按钮，也不输出 Product / Offer；
 * `data-pricing-amounts` 列出应当看得见的全部金额，上线与发布后检查据此逐笔核对（scripts/deploy/pricing-html.mjs）。
 */
export function PricingPreviewPage() {
  const { currency, plans } = PROJECT_PRICING_PREVIEW ?? { currency: 'usd', plans: [] }
  const amounts = plans.flatMap(({ price }) => previewAmounts(price))
  return (
    <MarketingShell>
      <StaticPageBreadcrumb path="/pricing" className="mx-auto max-w-6xl px-4 pt-12 md:px-8" />
      <PricingHeading title={m.pricing_preview_title()} subtitle={m.pricing_preview_subtitle()} />
      <section
        aria-label={m.pricing_page_plans_label()}
        data-pricing-state="preview"
        data-pricing-amounts={amounts
          .map((amount) => `${currency.toUpperCase()} ${(amount / 100).toFixed(2)}`)
          .join(',')}
        className="px-4 pb-16 md:px-8 md:pb-24"
      >
        <div className="mx-auto grid max-w-6xl gap-8">
          <Alert role="note" className="mx-auto max-w-xl">
            <Clock />
            <AlertTitle>{m.pricing_preview_notice_title()}</AlertTitle>
            <AlertDescription>{m.pricing_preview_notice_desc()}</AlertDescription>
          </Alert>
          <ul className="grid gap-4 sm:grid-cols-2 md:grid-cols-3">
            {plans.map((plan) => (
              <PreviewCard key={localized(plan.name)} plan={plan} currency={currency} />
            ))}
          </ul>
        </div>
      </section>
    </MarketingShell>
  )
}

function PreviewCard({ plan, currency }: { plan: PricingPreviewPlan; currency: string }) {
  const format = (amount: number) => formatPrice(amount, currency, getLocale())
  return (
    <PlanCard
      heading="h2"
      name={localized(plan.name)}
      highlighted={plan.highlighted}
      items={plan.items.map((item) => localized(item))}
      {...priceLines(plan.price, format)}
    />
  )
}

/** 大字金额、周期与下面一行说明；月付、年付都有时两笔同时写出，不做切换 */
function priceLines(price: PricingPreviewPlan['price'], format: (amount: number) => string) {
  if (previewAmounts(price).every((amount) => amount === 0))
    return { amount: format(0), note: '\u00a0' }
  if (price.once !== undefined)
    return { amount: format(price.once), note: m.pricing_preview_note_once() }
  if (price.month === undefined)
    return {
      amount: format(price.year),
      period: m.pricing_page_per_year(),
      note: m.pricing_page_note_yearly({ price: format(Math.round(price.year / 12)) }),
    }
  return {
    amount: format(price.month),
    period: m.pricing_page_per_month(),
    note:
      price.year === undefined
        ? m.pricing_page_note_monthly_only()
        : m.pricing_page_note_monthly_or_yearly({ price: format(price.year) }),
  }
}

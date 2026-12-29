import {
  Button,
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
  cn,
} from '@saas/ui'
import { Link } from '@tanstack/react-router'
import { useEffect, useState } from 'react'
import { m } from '../../../paraglide/messages.js'
import { getLocale } from '../../../paraglide/runtime.js'
import { timedRead } from '../../app-shell/timed-read.ts'
import { getMarketingPricing } from '../pricing.functions.ts'
import {
  type BillingInterval,
  groupPricingPlans,
  marketingPlans,
  PRICING_POLL_MS,
  type PricingPlan,
  planPrice,
  subscriptionDisplayPrice,
} from '../pricing-data.ts'
import { LIVE_PRICING_READ_TIMEOUT_MS } from '../pricing-live.ts'
import { Section } from './section.tsx'

export type { BillingInterval, PricingPlan } from '../pricing-data.ts'

/** 营销页整数金额省略小数；`exact` 用于账单等需要与渠道账单逐位一致的场景 */
export function formatPrice(
  amount: number,
  currency: string,
  locale: string,
  { exact = false }: { exact?: boolean } = {},
): string {
  return new Intl.NumberFormat(locale, {
    style: 'currency',
    currency: currency.toUpperCase(),
    ...(exact ? {} : { maximumFractionDigits: amount % 100 === 0 ? 0 : 2 }),
  }).format(amount / 100)
}

export function Pricing({ plans: initialPlans }: { plans: readonly PricingPlan[] }) {
  const [plans, setPlans] = useState(initialPlans)
  const [interval, setInterval] = useState<BillingInterval>('month')
  useEffect(() => {
    const lifetime = new AbortController()
    let reading = false
    // 首页首屏是预渲染时的构建快照，水合后读一次、之后按小时读；服务端只能给快照（冷缓存）时保留当前展示，
    // 拿到正式目录后不会被换回快照。读取超时或卸载时中止请求，同一时间最多一笔。
    const refresh = async () => {
      if (reading) return
      reading = true
      try {
        const catalog = await timedRead(
          (signal) => getMarketingPricing({ signal }),
          LIVE_PRICING_READ_TIMEOUT_MS,
          lifetime.signal,
        )
        if (!lifetime.signal.aborted && !catalog.snapshot) setPlans(marketingPlans(catalog))
      } catch {
        // 网络不可达、超时时保留当前展示。
      } finally {
        reading = false
      }
    }
    void refresh()
    const timer = window.setInterval(refresh, PRICING_POLL_MS)
    return () => {
      lifetime.abort()
      window.clearInterval(timer)
    }
  }, [])
  const groups = groupPricingPlans(plans)
  const hasYearly = groups.subscriptions.some((plan) =>
    plan.prices.some((price) => price.interval === 'year'),
  )
  return (
    <Section
      id="pricing"
      title={m.marketing_pricing_title()}
      subtitle={m.marketing_pricing_subtitle()}
    >
      {hasYearly && (
        // 触屏上间距加到 8：小号按钮扩大的点击区域不盖住相邻选项（设计规范 §4 触控目标）
        <fieldset className="mx-auto flex rounded-lg border p-1 pointer-coarse:gap-2">
          <legend className="sr-only">{m.marketing_pricing_title()}</legend>
          {(['month', 'year'] as const).map((value) => (
            <Button
              key={value}
              type="button"
              size="sm"
              variant={interval === value ? 'secondary' : 'ghost'}
              aria-pressed={interval === value}
              onClick={() => setInterval(value)}
            >
              {value === 'month' ? m.marketing_pricing_per_month() : m.marketing_pricing_per_year()}
            </Button>
          ))}
        </fieldset>
      )}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {[...groups.subscriptions, ...groups.creditPacks].map((plan) => (
          <PlanCard key={plan.key} plan={plan} interval={interval} />
        ))}
      </div>
      <p className="text-center text-body text-muted-foreground">{m.billing_coexist_order()}</p>
      <p className="text-center">
        <Link to="/pricing" className="text-body underline underline-offset-4">
          {m.marketing_pricing_details()}
        </Link>
      </p>
    </Section>
  )
}

function PlanCard({ plan, interval }: { plan: PricingPlan; interval: BillingInterval }) {
  const locale = getLocale()
  // 只有一种周期的订阅在两种切换下都显示那一笔，后缀跟着实际周期
  const display =
    plan.type === 'subscription' ? subscriptionDisplayPrice(plan, interval) : undefined
  const price = display?.price ?? planPrice(plan, interval)
  const suffix =
    plan.type === 'credit_pack'
      ? m.marketing_pricing_one_time()
      : (display?.interval ?? interval) === 'month'
        ? m.marketing_pricing_per_month()
        : m.marketing_pricing_per_year()
  const details = [
    plan.type === 'subscription'
      ? m.marketing_pricing_credits_monthly({ count: plan.credits })
      : m.marketing_pricing_credits_pack({ count: plan.credits }),
    plan.maxSeats !== null && m.marketing_pricing_seats({ count: plan.maxSeats }),
    plan.storageGb !== null && m.marketing_pricing_storage({ count: plan.storageGb }),
    plan.creditExpiryDays !== null && m.marketing_pricing_expiry({ count: plan.creditExpiryDays }),
  ].filter((item) => item !== false)
  return (
    <Card className={cn(plan.highlighted && 'border-primary ring-1 ring-primary')}>
      <CardHeader>
        <CardTitle>
          <h3>{plan.name}</h3>
        </CardTitle>
        {plan.highlighted && <CardDescription>{m.marketing_pricing_popular()}</CardDescription>}
      </CardHeader>
      <CardContent className="grid gap-4">
        <p>
          <span className="font-semibold text-display">
            {price
              ? formatPrice(price.amount, price.currency, locale)
              : plan.key === 'free'
                ? formatPrice(0, 'usd', locale)
                : '—'}
          </span>{' '}
          {price && <span className="text-muted-foreground text-body">{suffix}</span>}
        </p>
        <ul className="grid gap-1.5 text-muted-foreground text-body">
          {details.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      </CardContent>
      <CardFooter className="mt-auto">
        <Button asChild className="w-full" variant={plan.highlighted ? 'default' : 'outline'}>
          <Link to="/register" data-link-zone="action">
            {m.marketing_pricing_cta()}
          </Link>
        </Button>
      </CardFooter>
    </Card>
  )
}

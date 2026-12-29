import { Alert, AlertDescription, AlertTitle, Badge, Button, cn } from '@saas/ui'
import { Check, CircleAlert, CreditCard } from '@saas/ui/icons'
import { Link } from '@tanstack/react-router'
import { type ReactNode, useState } from 'react'
import { m } from '../../paraglide/messages.js'
import { getLocale } from '../../paraglide/runtime.js'
import { pricingPackExpiry, pricingPacksCopy } from '../billing/expiry-copy.ts'
import {
  type BillingInterval,
  type groupPricingPlans,
  type PricingKind,
  type PricingPlan,
  packExpiryDays,
  planPrice,
  subscriptionDisplayPrice,
  yearlySavings,
} from './pricing-data.ts'
import {
  credits,
  PackGroup,
  PricingColumns,
  planEntitlements,
  SkeletonColumns,
  SubscriptionGroup,
} from './pricing-frame.tsx'
import { PROJECT_PRICING_KIND } from './pricing-kind.project.ts'
import { formatPrice } from './sections/pricing.tsx'

export type PricingGroupsData = ReturnType<typeof groupPricingPlans<PricingPlan>>

/**
 * 订阅与积分包并列：月付/年付切换只作用于订阅组；只有积分包时不显示切换与订阅组，
 * 只有订阅时订阅组占满宽度。两组都没有时显示空状态。
 */
export function PricingGroups({
  groups,
  paymentsAvailable,
  purchaseClosed = false,
  initialInterval = 'month',
}: {
  groups: PricingGroupsData
  paymentsAvailable: boolean
  /** 应用打不开：付费按钮照常显示但不可点，不给去应用的链接。只是没配好支付渠道时不关 */
  purchaseClosed?: boolean | undefined
  initialInterval?: BillingInterval
}) {
  const [interval, setInterval] = useState<BillingInterval>(initialInterval)
  if (groups.subscriptions.length === 0 && groups.creditPacks.length === 0) return <PricingEmpty />
  const both = groups.subscriptions.length > 0 && groups.creditPacks.length > 0
  const hasYearly = groups.subscriptions.some((plan) =>
    plan.prices.some((price) => price.interval === 'year'),
  )
  const saving = yearlySavings(groups.subscriptions)
  const packExpiry = packExpiryDays(groups.creditPacks)
  // 免费套餐的 0 元按首个付费订阅的币种显示
  const currency =
    groups.subscriptions.flatMap((plan) => plan.prices)[0]?.currency ??
    groups.creditPacks.flatMap((plan) => plan.prices)[0]?.currency ??
    'usd'
  return (
    <div className="grid gap-4">
      <PricingColumns
        subscriptions={
          groups.subscriptions.length > 0 && (
            <SubscriptionGroup
              labelled
              cycle={
                hasYearly && (
                  // 触屏上间距加到 8：小号按钮扩大的点击区域不盖住相邻选项（设计规范 §4 触控目标）
                  <fieldset className="inline-flex gap-0.5 rounded-lg bg-muted p-0.5 pointer-coarse:gap-2">
                    <legend className="sr-only">{m.pricing_page_cycle()}</legend>
                    {(['month', 'year'] as const).map((value) => (
                      <Button
                        key={value}
                        type="button"
                        size="compact"
                        variant={interval === value ? 'outline' : 'ghost'}
                        aria-pressed={interval === value}
                        className={cn(interval === value && 'bg-surface-3 shadow-surface-2')}
                        onClick={() => setInterval(value)}
                      >
                        {value === 'month' ? m.pricing_page_monthly() : m.pricing_page_yearly()}
                        {value === 'year' && saving.max > 0 && (
                          <Badge color="green" size="compact">
                            {saving.uniform
                              ? m.pricing_page_save({ percent: saving.max })
                              : m.pricing_page_save_up_to({ percent: saving.max })}
                          </Badge>
                        )}
                      </Button>
                    ))}
                  </fieldset>
                )
              }
            >
              {groups.subscriptions.map((plan) => (
                <SubscriptionCard
                  key={plan.key}
                  plan={plan}
                  interval={interval}
                  currency={currency}
                  closed={purchaseClosed}
                />
              ))}
            </SubscriptionGroup>
          )
        }
        packs={
          groups.creditPacks.length > 0 && (
            <PackGroup labelled wide={!both} desc={pricingPacksCopy(packExpiry).group}>
              {groups.creditPacks.map((plan) => (
                <PackRow key={plan.key} plan={plan} closed={purchaseClosed} />
              ))}
            </PackGroup>
          )
        }
      />
      {!paymentsAvailable && (
        <p role="status" className="text-caption text-muted-foreground">
          {m.pricing_page_payments_unavailable()}
        </p>
      )}
    </div>
  )
}

function SubscriptionCard({
  plan,
  interval,
  currency,
  closed,
}: {
  plan: PricingPlan
  interval: BillingInterval
  currency: string
  closed: boolean
}) {
  const locale = getLocale()
  const display = subscriptionDisplayPrice(plan, interval)
  // 月付时把年付价格也写在页面上：不执行脚本的爬虫切换不了周期，报价数据里的每个价格都要看得到
  const yearly = subscriptionDisplayPrice(plan, 'year')
  const free = !display && plan.key === 'free'
  const variant = plan.highlighted ? 'default' : 'outline'
  const note = free
    ? m.pricing_page_note_free()
    : !display
      ? '\u00a0'
      : display.monthlyOnly
        ? m.pricing_page_note_monthly_only()
        : display.interval === 'year'
          ? m.pricing_page_note_yearly({
              price: formatPrice(
                Math.round(display.price.amount / 12),
                display.price.currency,
                locale,
              ),
            })
          : yearly && yearly.interval === 'year'
            ? m.pricing_page_note_monthly_or_yearly({
                price: formatPrice(yearly.price.amount, yearly.price.currency, locale),
              })
            : m.pricing_page_note_monthly()
  return (
    <PlanCard
      name={plan.name}
      highlighted={plan.highlighted}
      amount={
        display
          ? formatPrice(display.price.amount, display.price.currency, locale)
          : free
            ? formatPrice(0, currency, locale)
            : m.pricing_page_price_unavailable()
      }
      period={
        display &&
        (display.interval === 'month' ? m.pricing_page_per_month() : m.pricing_page_per_year())
      }
      note={note}
      items={planEntitlements(plan)}
      action={
        free ? (
          <Button asChild variant={variant}>
            <Link to="/register" data-link-zone="action">
              {m.pricing_page_start_free()}
            </Link>
          </Button>
        ) : (
          <PaidAction
            closed={closed}
            variant={variant}
            label={m.pricing_page_subscribe_label({ name: plan.name })}
          >
            {m.pricing_page_subscribe()}
          </PaidAction>
        )
      }
    />
  )
}

/** 套餐卡的外观：真实套餐与预告价格（pricing-preview-page.tsx，没有 `action`）共用 */
export function PlanCard({
  name,
  heading: Heading = 'h3',
  highlighted = false,
  amount,
  period,
  note,
  action,
  items,
}: {
  name: string
  heading?: 'h2' | 'h3'
  highlighted?: boolean | undefined
  amount: string
  period?: string | undefined
  note: string
  action?: ReactNode
  items: readonly string[]
}) {
  return (
    <li
      className={cn(
        'relative flex flex-col gap-4 rounded-xl bg-card p-6',
        highlighted ? 'shadow-surface-4 ring-2 ring-primary' : 'shadow-surface-2',
      )}
    >
      {highlighted && (
        <Badge color="accent" size="compact" className="-top-2.5 absolute left-6">
          {m.pricing_page_recommended()}
        </Badge>
      )}
      <Heading className="font-semibold text-title">{name}</Heading>
      <div className="grid gap-0.5">
        <p className="flex items-baseline gap-1">
          <span className="font-semibold text-display">{amount}</span>
          {period && <span className="text-muted-foreground">{period}</span>}
        </p>
        <p className="text-caption text-muted-foreground">{note}</p>
      </div>
      {action}
      <ul className="grid gap-2 border-t pt-4">
        {items.map((item) => (
          <li key={item} className="flex items-start gap-2">
            <Check aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-success" />
            <span>{item}</span>
          </li>
        ))}
      </ul>
    </li>
  )
}

/** 付费入口：平时去应用里结账；应用打不开时是同样大小的不可点按钮，原因由页尾的支付说明给出 */
function PaidAction({
  closed,
  label,
  children,
  ...button
}: {
  closed: boolean
  label: string
  children: ReactNode
  variant: 'default' | 'outline'
  size?: 'sm'
}) {
  if (closed)
    return (
      <Button type="button" disabled aria-label={label} {...button}>
        {children}
      </Button>
    )
  return (
    <Button asChild {...button}>
      <Link to="/app" data-link-zone="action" aria-label={label}>
        {children}
      </Link>
    </Button>
  )
}

function PackRow({ plan, closed }: { plan: PricingPlan; closed: boolean }) {
  const locale = getLocale()
  const price = planPrice(plan, 'month')
  return (
    <li className="flex items-center gap-3 rounded-xl bg-card p-4 shadow-surface-2">
      <div className="grid min-w-0 flex-1 gap-0.5">
        <h3 className="font-semibold text-subtitle">{plan.name}</h3>
        <p className="text-caption text-muted-foreground">
          {m.pricing_page_pack_credits({ count: credits(plan.credits) })} ·{' '}
          {pricingPackExpiry(plan.creditExpiryDays)}
        </p>
      </div>
      <span className="font-semibold text-title">
        {price
          ? formatPrice(price.amount, price.currency, locale)
          : m.pricing_page_price_unavailable()}
      </span>
      <PaidAction
        closed={closed}
        size="sm"
        variant="outline"
        label={m.pricing_page_buy_label({ name: plan.name })}
      >
        {m.pricing_page_buy()}
      </PaidAction>
    </li>
  )
}

function PricingEmpty() {
  return (
    <div className="grid justify-items-center gap-3 rounded-xl border border-dashed px-4 py-12 text-center">
      <span
        aria-hidden="true"
        className="flex h-20 w-30 items-center justify-center rounded-xl bg-active text-muted-foreground"
      >
        <CreditCard className="size-6" />
      </span>
      <h2 className="mt-1 font-semibold text-title">{m.pricing_page_empty_title()}</h2>
      <p className="max-w-md text-muted-foreground">{m.pricing_page_empty_desc()}</p>
      <Button asChild className="mt-1">
        <Link to="/register" data-link-zone="action">
          {m.pricing_page_start_free()}
        </Link>
      </Button>
    </div>
  )
}

/** 读取失败：提示叠在骨架上方，骨架留在原位，下方内容不上移，重试时也不跳动 */
export function PricingError({
  onRetry,
  kind = PROJECT_PRICING_KIND,
}: {
  onRetry(): void
  kind?: PricingKind
}) {
  return (
    <div className="grid">
      <div aria-hidden="true" className="col-start-1 row-start-1 opacity-50">
        <SkeletonColumns kind={kind} />
      </div>
      <Alert
        variant="destructive"
        // 由 PricingBody 的状态区播报，这里不再重复
        role="group"
        className="z-10 col-start-1 row-start-1 mt-16 max-w-xl self-start justify-self-center shadow-surface-4"
      >
        <CircleAlert />
        <AlertTitle>{m.pricing_page_error_title()}</AlertTitle>
        <AlertDescription>
          <p>{m.pricing_page_error_desc()}</p>
          <Button type="button" size="sm" variant="outline" className="mt-1" onClick={onRetry}>
            {m.pricing_page_retry()}
          </Button>
        </AlertDescription>
      </Alert>
    </div>
  )
}

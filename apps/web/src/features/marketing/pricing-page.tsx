import { Alert, AlertDescription, AlertTitle, Badge, Button, cn } from '@saas/ui'
import {
  Calendar,
  Check,
  ChevronDown,
  CircleAlert,
  Clock,
  CreditCard,
  Package,
  Plus,
} from '@saas/ui/icons'
import { Link } from '@tanstack/react-router'
import { type ReactNode, type Ref, useState } from 'react'
import { m } from '../../paraglide/messages.js'
import { getLocale } from '../../paraglide/runtime.js'
import { templateConfig } from '../../server/template-config.ts'
import { pricingPackExpiry, pricingPacksCopy } from '../billing/expiry-copy.ts'
import { Bone } from '../shared/bone.tsx'
import {
  type BillingInterval,
  groupPricingPlans,
  type PricingFeature,
  type PricingKind,
  type PricingPlan,
  packExpiryDays,
  planPrice,
  pricingFeatures,
  subscriptionDisplayPrice,
  yearlySavings,
} from './pricing-data.ts'
import { PROJECT_PRICING_KIND } from './pricing-kind.project.ts'
import type { LivePricingStatus } from './pricing-live.ts'
import { placeholderPlans } from './pricing-placeholder.ts'
import { formatPrice } from './sections/pricing.tsx'

/** 目录区的状态：`loading` 目录未确认，`ready` 正式目录，`unavailable` 读取失败 */
export type PricingState = LivePricingStatus

export type PricingGroupsData = ReturnType<typeof groupPricingPlans<PricingPlan>>

const credits = (count: number) => new Intl.NumberFormat(getLocale()).format(count)

const heroCopy = {
  both: [m.pricing_page_title, m.pricing_page_subtitle],
  subscriptions: [m.pricing_page_title_subscriptions, m.pricing_page_subtitle_subscriptions],
  packs: [m.pricing_page_title_packs, m.pricing_page_subtitle_packs],
} as const

/** 定价页首屏：标题与说明，加载、错误与空状态用默认文案 */
export function PricingHero({ kind = 'both' }: { kind?: PricingKind | undefined }) {
  const [title, subtitle] = heroCopy[kind]
  return <PricingHeading title={title()} subtitle={subtitle()} />
}

/** 首屏的版式，预告价格页（pricing-preview-page.tsx）共用 */
export function PricingHeading({ title, subtitle }: { title: string; subtitle: string }) {
  return (
    <section className="px-4 pt-8 pb-12 md:px-8">
      <div className="mx-auto grid max-w-3xl justify-items-center gap-4 text-center">
        <span className="rounded-full border px-3 py-1 text-caption text-muted-foreground">
          {m.pricing_page_eyebrow()}
        </span>
        <h1 className="font-bold text-hero tracking-tight">{title}</h1>
        <p className="max-w-2xl text-heading text-muted-foreground">{subtitle}</p>
      </div>
    </section>
  )
}

/**
 * 积分规则条：只在订阅与积分包并存时说明叠加和扣费顺序。目录未确认时（不传 `packExpiry`）先占住位置，
 * 有效期由目录决定，这一项整项留空，不提前承诺
 */
export function PricingFacts({ packExpiry }: { packExpiry?: number | null | undefined }) {
  const facts = [
    {
      key: 'monthly',
      icon: Calendar,
      title: m.pricing_page_fact_monthly_title(),
      desc: m.pricing_page_fact_monthly_desc(),
    },
    packExpiry === undefined
      ? {
          key: 'pack',
          icon: Package,
          title: <Bone className="h-lh w-24 max-w-full text-subtitle" />,
          desc: <Bone className="h-lh w-32 max-w-full" />,
        }
      : { key: 'pack', icon: Package, ...pricingPacksCopy(packExpiry) },
    {
      key: 'stack',
      icon: Plus,
      title: m.pricing_page_fact_stack_title(),
      desc: m.pricing_page_fact_stack_desc(),
    },
    {
      key: 'order',
      icon: Clock,
      title: m.pricing_page_fact_order_title(),
      desc: m.pricing_page_fact_order_desc(),
    },
  ]
  return (
    <section aria-label={m.pricing_page_facts_label()} className="px-4 pb-12 md:px-8">
      {/* 间隙露出边框色作分隔线，任意列数下都不需要按位置判断边框 */}
      <ul className="mx-auto grid max-w-6xl gap-px overflow-hidden rounded-xl bg-border shadow-surface-2 sm:grid-cols-2 lg:grid-cols-4">
        {facts.map(({ key, icon: Icon, title, desc }) => (
          <li key={key} className="flex gap-3 bg-card p-4">
            <span
              aria-hidden="true"
              className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-active"
            >
              <Icon className="size-4" />
            </span>
            <span className="grid flex-1 gap-0.5">
              <span className="font-semibold text-subtitle">{title}</span>
              <span className="text-caption text-muted-foreground">{desc}</span>
            </span>
          </li>
        ))}
      </ul>
    </section>
  )
}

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

// 以下布局由真实内容与加载骨架共用：骨架占住同样的位置，目录到达后页面不跳动（e2e/pricing-layout.spec.ts）

function PricingColumns({ subscriptions, packs }: { subscriptions: ReactNode; packs: ReactNode }) {
  return (
    <div className={cn('grid items-start gap-8', subscriptions && packs && 'lg:grid-cols-10')}>
      {subscriptions}
      {packs}
    </div>
  )
}

function SubscriptionGroup({
  labelled = false,
  cycle,
  children,
}: {
  labelled?: boolean
  cycle: ReactNode
  children: ReactNode
}) {
  return (
    <section
      aria-labelledby={labelled ? 'pricing-subscriptions' : undefined}
      className="grid gap-4 lg:col-span-7"
    >
      <div className="flex flex-wrap items-center justify-between gap-4">
        <GroupHeading
          id={labelled ? 'pricing-subscriptions' : undefined}
          title={m.pricing_page_subscriptions()}
          desc={m.pricing_page_subscriptions_desc()}
        />
        {cycle}
      </div>
      <ul className="grid gap-4 sm:grid-cols-2 md:grid-cols-3">{children}</ul>
    </section>
  )
}

function PackGroup({
  labelled = false,
  wide,
  desc,
  children,
}: {
  labelled?: boolean
  /** 只有积分包时占满整行、横向排列 */
  wide: boolean
  desc: string
  children: ReactNode
}) {
  return (
    <section
      aria-labelledby={labelled ? 'pricing-packs' : undefined}
      className="grid gap-4 lg:col-span-3"
    >
      <div className="flex min-h-8 items-center">
        <GroupHeading
          id={labelled ? 'pricing-packs' : undefined}
          title={m.pricing_page_packs()}
          desc={desc}
        />
      </div>
      <ul className={cn('grid gap-3', wide && 'sm:grid-cols-2 lg:grid-cols-3')}>{children}</ul>
      {!wide && <p className="text-caption text-muted-foreground">{m.pricing_page_pack_order()}</p>}
    </section>
  )
}

/** 分组标题；加载骨架里没有 `id`，不进入标题大纲 */
function GroupHeading({
  id,
  title,
  desc,
}: {
  id: string | undefined
  title: string
  desc: string
}) {
  const Title = id ? 'h2' : 'p'
  return (
    <div className="grid gap-0.5">
      <Title id={id} className="font-semibold text-title">
        {title}
      </Title>
      <p className="text-caption text-muted-foreground">{desc}</p>
    </div>
  )
}

/** 权益文案：布尔权益只列出「有」的项，水印为负向权益不作卖点 */
function featureLabel(item: PricingFeature): string | null {
  switch (item.key) {
    case 'maxSeats':
      return m.pricing_page_feature_seats({ count: item.value })
    case 'storageGb':
      return m.pricing_page_feature_storage({ count: item.value })
    case 'maxConcurrentTasks':
      return m.pricing_page_feature_tasks({ count: item.value })
    case 'models':
      return item.value.length
        ? m.pricing_page_feature_models({ value: item.value.join(', ') })
        : null
    case 'publicApi':
      return item.value ? m.pricing_page_feature_api() : null
    case 'priorityQueue':
      return item.value ? m.pricing_page_feature_priority() : null
    default:
      return null
  }
}

/** 订阅卡列出的权益：每月积分与各项权益，加载骨架按它的条数占位 */
function planEntitlements(plan: PricingPlan): string[] {
  return [
    plan.credits > 0 ? m.pricing_page_credits_monthly({ count: credits(plan.credits) }) : null,
    ...pricingFeatures(plan.features).map(featureLabel),
  ].filter((item): item is string => Boolean(item))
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

/**
 * 骨架按构建快照（没有数据库时是仓库的套餐目录）决定卡片数与权益条数，只取数量，不显示快照里的名称和金额。
 * 快照里没有某一类套餐时，用常见数量占位
 */
const placeholder = groupPricingPlans(placeholderPlans)
const FALLBACK_ENTITLEMENTS = [4, 4, 4]
const FALLBACK_PACKS = 3

/** 加载态：与真实内容同一套布局、同样的行高，只画本项目有的套餐类型，目录到达后不跳动；读屏由 PricingBody 播报 */
export function PricingSkeleton({ kind = PROJECT_PRICING_KIND }: { kind?: PricingKind }) {
  return (
    <div aria-hidden="true">
      <SkeletonColumns kind={kind} />
    </div>
  )
}

function SkeletonColumns({ kind }: { kind: PricingKind }) {
  const plans = placeholder.subscriptions
  const entitlements = plans.length
    ? plans.map((plan) => planEntitlements(plan).length)
    : FALLBACK_ENTITLEMENTS
  const yearly =
    !plans.length || plans.some((plan) => plan.prices.some((price) => price.interval === 'year'))
  const packs = placeholder.creditPacks.length || FALLBACK_PACKS
  return (
    <PricingColumns
      subscriptions={
        kind !== 'packs' && (
          <SubscriptionGroup cycle={yearly && <Bone className="h-8 w-40" />}>
            {entitlements.map((count, index) => (
              <li
                // biome-ignore lint/suspicious/noArrayIndexKey: 固定数量的占位卡片
                key={index}
                className="flex flex-col gap-4 rounded-xl bg-card p-6 shadow-surface-2"
              >
                <Bone className="h-lh w-24 text-title" />
                <div className="grid gap-0.5">
                  <Bone className="h-lh w-30 text-display" />
                  <Bone className="h-lh w-4/5 text-caption" />
                </div>
                <Bone className="h-9 w-full pointer-coarse:h-11" />
                <div className="grid gap-2 border-t pt-4">
                  {Array.from({ length: count }, (_, row) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: 固定数量的占位行
                    <Bone key={row} className="h-lh w-3/4" />
                  ))}
                </div>
              </li>
            ))}
          </SubscriptionGroup>
        )
      }
      packs={
        kind !== 'subscriptions' && (
          <PackGroup wide={kind === 'packs'} desc={m.pricing_page_packs_desc_expiry()}>
            {Array.from({ length: packs }, (_, index) => (
              <li
                // biome-ignore lint/suspicious/noArrayIndexKey: 固定数量的占位行
                key={index}
                className="flex items-center gap-3 rounded-xl bg-card p-4 shadow-surface-2"
              >
                <div className="grid flex-1 gap-0.5">
                  <Bone className="h-lh w-24 text-subtitle" />
                  <Bone className="h-lh w-4/5 text-caption" />
                </div>
                <Bone className="h-lh w-14 text-title" />
                <Bone className="h-8 w-14" />
              </li>
            ))}
          </PackGroup>
        )
      }
    />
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

export function PricingFaq() {
  const questions = [
    {
      q: m.pricing_page_faq_1_q(),
      // 订阅积分批次在当月（年付按月）结束后再留 subscriptionCreditGraceHours 小时
      a: m.pricing_page_faq_1_a({ hours: templateConfig.billing.subscriptionCreditGraceHours }),
      open: true,
    },
    { q: m.pricing_page_faq_2_q(), a: m.pricing_page_faq_2_a(), open: true },
    { q: m.pricing_page_faq_3_q(), a: m.pricing_page_faq_3_a(), open: false },
    { q: m.pricing_page_faq_4_q(), a: m.pricing_page_faq_4_a(), open: false },
  ]
  return (
    <section aria-labelledby="pricing-faq" className="px-4 pb-16 md:px-8 md:pb-24">
      <div className="mx-auto max-w-3xl">
        <h2 id="pricing-faq" className="text-center font-semibold text-display">
          {m.pricing_page_faq_title()}
        </h2>
        <div className="mt-6 divide-y border-y">
          {questions.map((item) => (
            <details key={item.q} open={item.open} className="group">
              <summary className="flex cursor-pointer list-none items-center justify-between gap-4 py-4 font-medium marker:hidden">
                {item.q}
                <ChevronDown
                  aria-hidden="true"
                  className="size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-180"
                />
              </summary>
              <p className="pb-4 text-muted-foreground">{item.a}</p>
            </details>
          ))}
        </div>
      </div>
    </section>
  )
}

const stateMessage = {
  loading: () => m.pricing_page_loading(),
  ready: () => m.pricing_page_loaded(),
  unavailable: () => `${m.pricing_page_error_title()} ${m.pricing_page_error_desc()}`,
} as const satisfies Record<PricingState, () => string>

/**
 * 目录区。`data-pricing-state` 与正式目录里有价格的公开套餐数 `data-pricing-plans` 供发布后检查认出「读不到目录」
 * 和「还没建要收费的套餐」（scripts/deploy/pricing-html.mjs）；
 * 读屏的状态区一直挂载，只在状态变化时更新文字，按小时的重读不会重复播报。
 * `ref` 用于手动重试后接住焦点：重试按钮随失败提示一起消失。
 */
export function PricingBody({
  state,
  plans,
  ref,
  children,
}: {
  state: PricingState
  /** 正式目录里有价格的公开套餐数；目录未确认时不传 */
  plans?: number | undefined
  ref?: Ref<HTMLElement>
  children: ReactNode
}) {
  return (
    <section
      ref={ref}
      tabIndex={-1}
      aria-label={m.pricing_page_plans_label()}
      data-pricing-state={state}
      data-pricing-plans={plans}
      className="px-4 pb-16 outline-none md:px-8"
    >
      <p role="status" className="sr-only">
        {stateMessage[state]()}
      </p>
      {state === 'loading' && (
        <noscript>
          <p className="mx-auto max-w-6xl pb-8 text-center text-muted-foreground">
            {m.pricing_page_noscript()}
          </p>
        </noscript>
      )}
      <div className="mx-auto max-w-6xl">{children}</div>
    </section>
  )
}

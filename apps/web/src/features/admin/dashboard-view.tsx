import { configuredSiteIds, siteDisplayName } from '@saas/config'
import {
  Button,
  EmptyState,
  ErrorState,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  Skeleton,
  SkeletonGroup,
  Tooltip,
} from '@saas/ui'
import {
  type ChartPoint,
  DualLineChart,
  FunnelCard,
  formatDelta,
  KpiCard,
  KpiGrid,
  PendingStrip,
  RangeTabs,
  RetentionTable,
  StackedBarChart,
} from '@saas/ui/charts'
import { Clock, Info } from '@saas/ui/icons'
import { Link, useRouter } from '@tanstack/react-router'
import { type ReactNode, useState } from 'react'
import { m } from '../../paraglide-admin/messages.js'
import { getLocale } from '../../paraglide-admin/runtime.js'
import { templateConfig } from '../../server/template-config.ts'
import type {
  AdminDashboard,
  AdminDashboardBySite,
  AdminPendingItem,
  DashboardBucket,
  DashboardRange,
  Kpi,
} from './dashboard.server.ts'
import {
  at,
  axisFormatter,
  bucketTitle,
  currenciesOf,
  DAY_MS,
  dashboardFooter,
  fullSpark,
  minorFactor,
  minusSign,
  pick,
  revenueSegments,
} from './dashboard-format.ts'
import { siteDashboard, spaceSiteText } from './dashboard-sites.ts'
import { AdminPage } from './ui.tsx'

// 后台概况的页面主体（openspec admin-charts-console 4.1，设计稿 admin-charts/Main、SiteDark、SiteMobile、SiteEmpty）。
// 分站及合计共用服务端快照，页面只负责格式化与布局。

function MetricHint(props: { readonly metric: string; readonly children: ReactNode }) {
  const [pinned, setPinned] = useState(false)
  return (
    <Tooltip
      content={<div className="grid max-w-72 gap-1 whitespace-normal">{props.children}</div>}
      side="bottom"
      // 手机上提示框不贴屏幕边（设计师 12-09：左右各留 16）
      collisionPadding={16}
      {...(pinned && { forceOpen: true })}
    >
      <Button
        type="button"
        variant="ghost"
        size="icon-compact"
        className="-my-1.5 text-muted-foreground"
        aria-label={m.admin_dashboard_about({ metric: props.metric })}
        onClick={() => setPinned((open) => !open)}
        onBlur={() => setPinned(false)}
      >
        <Info aria-hidden="true" />
      </Button>
    </Tooltip>
  )
}

function useRetry() {
  const router = useRouter()
  const [busy, setBusy] = useState(false)
  return {
    label: m.admin_dashboard_retry(),
    busy,
    onRetry: () => {
      setBusy(true)
      void router.invalidate().finally(() => setBusy(false))
    },
  }
}

export interface AdminDashboardViewProps {
  readonly range: DashboardRange
  readonly dashboard: AdminDashboard | null
  readonly pending: AdminPendingItem[] | null
  readonly onRangeChange: (range: DashboardRange) => void
  readonly scope?: {
    readonly selected: string
    readonly batch: AdminDashboardBySite | null | undefined
    readonly onChange: (site: string) => void
  }
}

const tabs =
  'max-w-full overflow-x-auto whitespace-nowrap pointer-coarse:p-1! pointer-coarse:*:min-h-9!'
const multiKpis = 'grid grid-cols-2 gap-3 lg:grid-cols-3 xl:grid-cols-5'

export function AdminDashboardView(props: AdminDashboardViewProps) {
  const retry = useRetry()
  const locale = getLocale()
  const { scope } = props
  const state = scope ? siteDashboard(scope.batch, scope.selected, locale, templateConfig) : null
  const dashboard = state ? (state.kind === 'ready' ? state.dashboard : null) : props.dashboard
  const pending = state && 'pending' in state ? state.pending : props.pending
  const footer =
    dashboard &&
    dashboardFooter(
      state?.kind === 'ready' ? state.dataThrough : dashboard.dataThrough,
      templateConfig.admin.timeZone,
      locale,
      new Date(),
    )
  const sites = configuredSiteIds(templateConfig).map((value) => ({
    value,
    label: spaceSiteText(siteDisplayName(templateConfig, value, locale), locale),
  }))
  const options = [...sites, { value: 'all', label: m.admin_all_sites() }]
  const ranges: readonly DashboardRange[] = [7, 30, 90]
  const rangeLabels = {
    7: m.admin_dashboard_range_7(),
    30: m.admin_dashboard_range_30(),
    90: m.admin_dashboard_range_90(),
  }
  const rangeTabs = (
    <RangeTabs
      {...(scope && { className: tabs })}
      label={m.admin_dashboard_range()}
      value={String(props.range)}
      onChange={(value) => props.onRangeChange(Number(value) as DashboardRange)}
      options={ranges.map((range) => ({ value: String(range), label: rangeLabels[range] }))}
    />
  )
  return (
    <AdminPage
      title={m.admin_overview()}
      {...(scope && {
        actionsClassName: 'min-w-0 max-w-full max-lg:w-full max-sm:flex-col max-sm:items-start',
      })}
      actions={
        scope ? (
          <>
            {sites.length <= 3 ? (
              <RangeTabs
                className={tabs}
                label={m.admin_site_filter()}
                value={scope.selected}
                onChange={scope.onChange}
                options={options}
              />
            ) : (
              <Select value={scope.selected} onValueChange={scope.onChange}>
                <SelectTrigger
                  className="min-w-36"
                  aria-label={m.admin_site_filter()}
                  placeholder={m.admin_site_filter()}
                  valueLabel={options.find(({ value }) => value === scope.selected)?.label}
                />
                <SelectContent>
                  {options.map(({ value, label }, index) => (
                    <SelectItem key={value} value={value} index={index}>
                      {label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
            {rangeTabs}
          </>
        ) : (
          rangeTabs
        )
      }
    >
      {state?.kind === 'loading' ? (
        <SkeletonGroup label={m.admin_dashboard_loading()}>
          <div className="grid grid-cols-1 gap-6">
            <div className="sc-pending">
              {[1, 2, 3].map((id) => (
                <Skeleton key={id} shape="block" className="h-11" />
              ))}
            </div>
            <div className={multiKpis}>
              {[1, 2, 3, 4, 5].map((id) => (
                <div key={id} className="sc-kpi">
                  <Skeleton className="h-4 w-1/2" />
                  <Skeleton className="h-8 w-2/3" />
                  <Skeleton className="h-12 sm:h-6" />
                </div>
              ))}
            </div>
            <div className="grid gap-4 lg:grid-cols-2">
              {[1, 2, 3, 4, 5, 6].map((id) => (
                <div key={id} className="grid gap-4 rounded-xl border bg-card p-4 sm:p-6">
                  <Skeleton className="h-5 w-1/2" />
                  <Skeleton shape="block" className="h-45" />
                </div>
              ))}
            </div>
          </div>
        </SkeletonGroup>
      ) : (
        <Pending
          items={pending}
          retry={retry}
          allSitesFallback={state?.kind === 'error' && scope?.selected !== 'all'}
        />
      )}
      {state?.kind === 'error' ? (
        <ErrorState title={m.admin_dashboard_overview_error()} retry={retry} />
      ) : state?.kind === 'processing' ? (
        <div role="status" className="wrap-anywhere">
          <EmptyState
            icon={Clock}
            title={
              state.site
                ? spaceSiteText(m.admin_dashboard_site_pending({ site: state.site }), locale)
                : m.admin_dashboard_totals_pending()
            }
            description={
              <>
                {state.sites && (
                  <span className="block">
                    {spaceSiteText(m.admin_dashboard_lagging_sites({ sites: state.sites }), locale)}
                  </span>
                )}
                {m.admin_dashboard_check_later()}
              </>
            }
          />
        </div>
      ) : state?.kind === 'ready' && state.sites ? (
        <div
          role="status"
          className="flex items-start gap-2 rounded-lg bg-muted px-4 py-3 text-body wrap-anywhere"
        >
          <Clock aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
          {spaceSiteText(m.admin_dashboard_lagging_sites({ sites: state.sites }), locale)}
        </div>
      ) : null}
      {dashboard ? (
        <>
          <Metrics key={scope?.selected} dashboard={dashboard} multiSite={!!scope} />
          {state?.kind === 'ready' ? (
            <div className="grid gap-1 text-muted-foreground text-caption">
              <p>{footer}</p>
              {state.unassignedHistory && (
                <p className="text-balance">{m.admin_dashboard_unassigned_history()}</p>
              )}
            </div>
          ) : (
            <p className="text-muted-foreground text-caption">{footer}</p>
          )}
        </>
      ) : !scope ? (
        <div className="rounded-lg border bg-card">
          <ErrorState size="inline" title={m.admin_dashboard_metrics_error()} retry={retry} />
        </div>
      ) : null}
    </AdminPage>
  )
}

function Pending(props: {
  readonly allSitesFallback: boolean
  readonly items: AdminPendingItem[] | null
  readonly retry: ReturnType<typeof useRetry>
}) {
  if (props.items === null)
    return (
      <div className="rounded-lg border bg-card">
        <ErrorState size="inline" title={m.admin_dashboard_pending_error()} retry={props.retry} />
      </div>
    )
  // 计费与插件都没启用时没有待处理项，整排不显示
  if (props.items.length === 0) return null
  const byId = new Map(props.items.map((item) => [item.id, item]))
  const label = props.allSitesFallback
    ? m.admin_dashboard_all_sites_pending()
    : m.admin_dashboard_pending()
  const strip = (
    <PendingStrip
      label={label}
      unknownText={m.admin_dashboard_none()}
      formatCount={(count) => new Intl.NumberFormat(getLocale()).format(count)}
      items={props.items.map((item) => ({
        id: item.id,
        label: item.label,
        count: item.count,
        href: item.to,
      }))}
      renderLink={({ item, className, children }) => {
        const source = byId.get(item.id)
        return (
          <Link
            to={item.href as '/admin'}
            {...(source?.search && { search: source.search as never })}
            className={className}
          >
            {children}
          </Link>
        )
      }}
    />
  )
  return props.allSitesFallback ? (
    <div className="grid min-w-0 gap-2">
      <h3 className="font-medium text-body">{label}</h3>
      {strip}
    </div>
  ) : (
    strip
  )
}

function Metrics({
  dashboard,
  multiSite,
}: {
  readonly dashboard: AdminDashboard
  readonly multiSite: boolean
}) {
  const locale = getLocale()
  const currencies = currenciesOf(dashboard)
  const [selected, setCurrency] = useState(currencies[0] ?? 'USD')
  const currency = currencies.includes(selected) ? selected : (currencies[0] ?? 'USD')
  const factor = minorFactor(currency)
  const integer = new Intl.NumberFormat(locale, { maximumFractionDigits: 0 })
  const number = (value: number) => integer.format(Math.round(value))
  /** 主单位金额；整数时不带小数 */
  const money = (major: number, digits?: number) =>
    minusSign(
      new Intl.NumberFormat(locale, {
        style: 'currency',
        currency,
        currencyDisplay: 'narrowSymbol',
        ...(digits !== undefined
          ? { maximumFractionDigits: digits, minimumFractionDigits: 0 }
          : Number.isInteger(major) && { maximumFractionDigits: 0, minimumFractionDigits: 0 }),
      }).format(major),
    )
  const plural = new Intl.PluralRules(locale)
  const people = (count: number) =>
    plural.select(count) === 'one'
      ? m.admin_dashboard_people_one({ count: number(count) })
      : m.admin_dashboard_people_other({ count: number(count) })
  const percent = (ratio: number, digits = 0) =>
    new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: digits }).format(ratio)
  const shortDate = new Intl.DateTimeFormat(locale, {
    month: '2-digit',
    day: '2-digit',
    timeZone: 'UTC',
  })
  const weekly = dashboard.bucket === 'week'
  const bucketWord = weekly ? m.admin_dashboard_week() : m.admin_dashboard_day()
  const vs = m.admin_dashboard_vs_previous()
  const none = m.admin_dashboard_none()
  const { kpis } = dashboard
  const axisNumber = axisFormatter(locale)
  const axisMoney = axisFormatter(locale, currency)
  // 数字卡的值到百万级时用紧凑写法（「93.7亿」「$1750万」）：390 宽卡片里长数字会在中间折行；提示里仍写完整数字
  const BIG = 1_000_000
  const big = (value: number) => (Math.abs(value) >= BIG ? axisNumber(value) : number(value))
  const bigMoney = (major: number, digits?: number) =>
    Math.abs(major) >= BIG ? axisMoney(major) : money(major, digits)
  /** 较上期以共享读取的 delta 为准：它为 null（上期为 0、任一期缺值或数据不全）时显示「—」 */
  const deltaOf = (
    kpi: Pick<Kpi<number | null>, 'value' | 'previous' | 'delta'>,
    mode: 'ratio' | 'points' = 'ratio',
  ) => (kpi.delta === null ? null : formatDelta(kpi.value, kpi.previous, { mode, locale }))

  // 每个时间段一份坐标点；90 天时一周一根柱子，提示写该周在区间内的起止日期；
  // 首尾不满 7 天的周画浅一档，提示里写明含几天，不被看成暴跌
  const titled = dashboard.series.map((row) => ({
    row,
    tick: shortDate.format(at(row.start)),
    title: bucketTitle(row, weekly, locale),
    ...(row.partial && {
      partialNote:
        plural.select(row.days) === 'one'
          ? m.admin_dashboard_partial_week_one({ days: number(row.days) })
          : m.admin_dashboard_partial_week_other({ days: number(row.days) }),
    }),
  }))
  const points = (values: (row: DashboardBucket) => number[]): ChartPoint[] =>
    titled.map(({ row, ...point }) => ({ ...point, values: values(row) }))

  // 收入柱高为净额（退款先扣同类收入）；净额为负时不画，提示里写明毛收入与退款。
  // 只有退款的区间柱高为 0 但不算空图，仍能悬停、聚焦看到退款
  const revenueRows = new Map<ChartPoint, DashboardBucket>()
  let revenueHasData = false
  const revenuePoints = titled.map(({ row, ...rest }) => {
    const segments = revenueSegments(row, currency)
    if (segments.hasData) revenueHasData = true
    const point = {
      ...rest,
      values: [segments.oneTime / factor, segments.subscription / factor],
    }
    revenueRows.set(point, row)
    return point
  })
  const revenueValue = pick(kpis.revenue.value, currency)
  const revenuePrevious = pick(kpis.revenue.previous, currency)
  const revenueDelta =
    Object.entries(kpis.revenue.delta).find(([key]) => key.toUpperCase() === currency)?.[1] ?? null
  const revenueSpark =
    Object.entries(kpis.revenue.spark).find(([key]) => key.toUpperCase() === currency)?.[1] ??
    dashboard.series.map(() => 0)
  const mrr = pick(dashboard.mrr, currency)

  const succeeded = dashboard.series.reduce((total, row) => total + row.generationsSucceeded, 0)
  const failed = dashboard.series.reduce((total, row) => total + row.generationsFailed, 0)
  const conversion = kpis.paidConversion
  const overageModels = Object.entries(dashboard.overage.byModel).sort((a, b) => b[1] - a[1])
  const { funnel } = dashboard

  return (
    <>
      {currencies.length > 1 ? (
        <RangeTabs
          className="max-w-full flex-wrap self-end"
          label={m.admin_dashboard_currency()}
          value={currency}
          onChange={setCurrency}
          options={currencies.map((code) => ({ value: code, label: code }))}
        />
      ) : null}
      <KpiGrid
        className={multiSite ? multiKpis : 'grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5'}
      >
        <KpiCard
          label={m.admin_dashboard_registrations()}
          labelAddon={
            <MetricHint metric={m.admin_dashboard_registrations()}>
              {m.admin_dashboard_registrations_hint()}
            </MetricHint>
          }
          value={big(kpis.registrations.value)}
          deltaLabel={vs}
          delta={deltaOf(kpis.registrations)}
          noDelta={none}
          spark={fullSpark(kpis.registrations.spark, dashboard.series)}
        />
        <KpiCard
          label={m.admin_dashboard_revenue()}
          labelAddon={
            <MetricHint metric={m.admin_dashboard_revenue()}>
              <p>{m.admin_dashboard_revenue_hint()}</p>
              {mrr > 0 ? (
                <p>{m.admin_dashboard_revenue_mrr({ amount: money(mrr / factor) })}</p>
              ) : null}
            </MetricHint>
          }
          value={bigMoney(
            revenueValue / factor,
            Math.abs(revenueValue / factor) >= 1000 ? 0 : undefined,
          )}
          deltaLabel={vs}
          delta={deltaOf({ value: revenueValue, previous: revenuePrevious, delta: revenueDelta })}
          noDelta={none}
          spark={fullSpark(revenueSpark, dashboard.series)}
        />
        <KpiCard
          label={m.admin_dashboard_paying_users()}
          labelAddon={
            <MetricHint metric={m.admin_dashboard_paying_users()}>
              {m.admin_dashboard_paying_users_hint()}
            </MetricHint>
          }
          value={big(kpis.payingUsers.value)}
          deltaLabel={vs}
          delta={deltaOf(kpis.payingUsers)}
          noDelta={none}
          spark={fullSpark(kpis.payingUsers.spark, dashboard.series)}
        />
        <KpiCard
          label={m.admin_dashboard_paid_conversion()}
          labelAddon={
            <MetricHint metric={m.admin_dashboard_paid_conversion()}>
              {m.admin_dashboard_paid_conversion_hint()}
            </MetricHint>
          }
          value={conversion.value === null ? none : percent(conversion.value, 1)}
          deltaLabel={vs}
          delta={deltaOf(conversion, 'points')}
          deltaUnit={m.admin_dashboard_points()}
          noDelta={none}
          spark={fullSpark(conversion.spark, dashboard.series)}
        />
        <KpiCard
          label={m.admin_dashboard_credits_consumed()}
          labelAddon={
            <MetricHint metric={m.admin_dashboard_credits_consumed()}>
              <p>{m.admin_dashboard_credits_consumed_hint()}</p>
              {dashboard.overage.total > 0 ? (
                <>
                  <p>{m.admin_dashboard_overage({ total: number(dashboard.overage.total) })}</p>
                  <ul>
                    {overageModels.map(([model, amount]) => (
                      <li key={model}>
                        {m.admin_dashboard_overage_model({ model, amount: number(amount) })}
                      </li>
                    ))}
                  </ul>
                </>
              ) : null}
            </MetricHint>
          }
          value={big(kpis.creditsConsumed.value)}
          deltaLabel={vs}
          delta={deltaOf(kpis.creditsConsumed)}
          noDelta={none}
          spark={fullSpark(kpis.creditsConsumed.spark, dashboard.series)}
        />
      </KpiGrid>
      <div className="grid gap-4 lg:grid-cols-2">
        <StackedBarChart
          title={m.admin_dashboard_registrations()}
          alt={m.admin_dashboard_registrations_alt({
            bucket: bucketWord,
            days: dashboard.range,
            total: number(kpis.registrations.value),
          })}
          emptyText={m.admin_dashboard_registrations_empty()}
          series={[{ label: m.admin_dashboard_registrations() }]}
          points={points((row) => [row.registrations])}
          formatValue={number}
          formatAxis={axisNumber}
          tooltip={(point) => (
            <div className="sc-tooltip-value" data-testid="registrations-tooltip-count">
              {people(point.values[0] ?? 0)}
            </div>
          )}
        />
        <StackedBarChart
          title={m.admin_dashboard_revenue_title()}
          alt={m.admin_dashboard_revenue_alt({
            bucket: bucketWord,
            days: dashboard.range,
            total: money(revenueValue / factor),
          })}
          emptyText={m.admin_dashboard_revenue_empty()}
          empty={!revenueHasData}
          series={[
            { label: m.admin_dashboard_one_time() },
            { label: m.admin_dashboard_subscription() },
          ]}
          points={revenuePoints}
          formatValue={(value) => money(value, 0)}
          formatAxis={axisMoney}
          tooltip={(point) => {
            const row = revenueRows.get(point)
            if (!row) return null
            const oneTime = pick(row.revenueOneTime, currency)
            const subscription = pick(row.revenueSubscription, currency)
            const refunds = pick(row.refunds, currency)
            // 有退款时才列出退款与净额（跨天退款的那天毛收入为 0、净额为负）
            const lines: [string, number, string?][] = [
              [m.admin_dashboard_one_time(), oneTime, 'sc-fill-1'],
              [m.admin_dashboard_subscription(), subscription, 'sc-fill-2'],
              ...(refunds > 0
                ? ([
                    [m.admin_dashboard_refunds(), -refunds],
                    [m.admin_dashboard_net(), oneTime + subscription - refunds],
                  ] as [string, number][])
                : []),
            ]
            return lines.map(([label, amount, swatch]) => (
              <div key={label} className="sc-tooltip-row">
                <span aria-hidden="true" className={swatch ? `sc-swatch ${swatch}` : 'sc-swatch'} />
                <span>{label}</span>
                <span className="sc-strong">{money(amount / factor)}</span>
              </div>
            ))
          }}
        />
        <DualLineChart
          title={m.admin_dashboard_credits()}
          alt={m.admin_dashboard_credits_alt({ bucket: bucketWord, days: dashboard.range })}
          emptyText={m.admin_dashboard_credits_empty()}
          series={[
            { label: m.admin_dashboard_credits_used() },
            { label: m.admin_dashboard_credits_granted() },
          ]}
          points={points((row) => [row.creditsConsumed, row.creditsGranted])}
          formatValue={number}
          formatAxis={axisNumber}
        />
        <StackedBarChart
          title={m.admin_dashboard_generations()}
          alt={m.admin_dashboard_generations_alt({ bucket: bucketWord, days: dashboard.range })}
          emptyText={m.admin_dashboard_generations_empty()}
          series={[{ label: m.admin_dashboard_succeeded() }, { label: m.admin_dashboard_failed() }]}
          legendExtra={
            <span>
              {m.admin_dashboard_success_rate()}{' '}
              <span className="sc-strong sc-num">
                {succeeded + failed > 0 ? percent(succeeded / (succeeded + failed), 1) : none}
              </span>
            </span>
          }
          points={points((row) => [row.generationsSucceeded, row.generationsFailed])}
          formatValue={number}
          formatAxis={axisNumber}
        />
        <FunnelCard
          title={m.admin_dashboard_funnel()}
          formatValue={number}
          emptyText={m.admin_dashboard_funnel_empty()}
          noValue={none}
          steps={[
            { label: m.admin_dashboard_funnel_registered(), value: funnel.registered },
            // 后两步未核实时为 null：显示「—」、不写占比，与付费转化卡同一口径
            ...(
              [
                [m.admin_dashboard_funnel_activated(), funnel.activated, 0],
                [m.admin_dashboard_funnel_paid(), funnel.paid, 1],
              ] as const
            ).map(([label, value, digits]) => ({
              label,
              value,
              ...(value !== null &&
                funnel.registered > 0 && {
                  note: m.admin_dashboard_funnel_note({
                    percent: percent(value / funnel.registered, digits),
                  }),
                }),
            })),
          ]}
        />
        <RetentionTable
          title={m.admin_dashboard_retention()}
          cohortHeader={m.admin_dashboard_cohort()}
          sizeHeader={m.admin_dashboard_cohort_size()}
          weekHeaders={[1, 2, 3, 4].map((n) => m.admin_dashboard_week_n({ n }))}
          formatRatio={(ratio) => percent(ratio)}
          formatSize={number}
          emptyText={m.admin_dashboard_retention_empty()}
          rows={(dashboard.retention.some((row) => row.size > 0) ? dashboard.retention : []).map(
            (row) => ({
              cohort: `${shortDate.format(at(row.cohortWeek))} – ${shortDate.format(new Date(at(row.cohortWeek).getTime() + 6 * DAY_MS))}`,
              size: row.size,
              weeks: row.weeks,
            }),
          )}
        />
      </div>
    </>
  )
}

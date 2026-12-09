import { Button, ErrorState, Tooltip } from '@saas/ui'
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
import { Info } from '@saas/ui/icons'
import { Link, useRouter } from '@tanstack/react-router'
import { type ReactNode, useState } from 'react'
import { m } from '../../paraglide-admin/messages.js'
import { getLocale } from '../../paraglide-admin/runtime.js'
import { templateConfig } from '../../server/template-config.ts'
import type {
  AdminDashboard,
  AdminPendingItem,
  DashboardBucket,
  DashboardRange,
  Money,
} from './dashboard.server.ts'
import { AdminPage } from './ui.tsx'

// 后台概况的页面主体（openspec admin-charts-console 4.1，设计稿 admin-charts/Main、SiteDark、SiteMobile、SiteEmpty）。
// 数据全部来自 readAdminDashboard / readAdminPending；本文件只做格式化与布局，口径不在这里另算。

/** 每日汇总的触发时刻（UTC 小时），与 apps/jobs 的 '0 3 * * *' 一致；页脚换算到后台时区 */
const SUMMARY_HOUR_UTC = 3
const DAY_MS = 86_400_000

const at = (day: string) => new Date(`${day}T00:00:00.000Z`)

/** 金额最小单位换成主单位要除的数（USD 100、JPY 1） */
function minorFactor(currency: string) {
  const digits =
    new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions()
      .maximumFractionDigits ?? 2
  return 10 ** digits
}

function currenciesOf(dashboard: AdminDashboard): string[] {
  const set = new Set<string>()
  const add = (money: Money) => {
    for (const currency of Object.keys(money)) set.add(currency.toUpperCase())
  }
  add(dashboard.kpis.revenue.value)
  add(dashboard.kpis.revenue.previous)
  for (const row of dashboard.series) {
    add(row.revenueOneTime)
    add(row.revenueSubscription)
    add(row.refunds)
  }
  return set.size > 0 ? [...set].sort() : [templateConfig.billing.currency.toUpperCase()]
}

/** 按币种取金额（汇总里的币种键大小写与付款记录一致，这里不区分大小写） */
function pick(money: Money, currency: string) {
  let total = 0
  for (const [key, amount] of Object.entries(money))
    if (key.toUpperCase() === currency) total += amount
  return total
}

/** 后台时区里的「MM-DD」与「HH:mm」 */
function zonedParts(date: Date, timeZone: string) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone,
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(date)
      .map((part) => [part.type, part.value]),
  )
  return { date: `${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` }
}

function zoneName(timeZone: string) {
  return timeZone === 'Asia/Shanghai' ? m.admin_dashboard_zone_beijing() : timeZone
}

/** 页脚：数据到 MM-DD HH:mm（时区），每天 HH:mm 更新（design 决策 9） */
export function dashboardFooter(dataThrough: string | null, timeZone: string) {
  const zone = zoneName(timeZone)
  const hour = zonedParts(new Date(Date.UTC(2000, 0, 1, SUMMARY_HOUR_UTC)), timeZone).time
  if (!dataThrough) return m.admin_dashboard_footer_none({ hour, zone })
  const through = zonedParts(new Date(dataThrough), timeZone)
  return m.admin_dashboard_footer({ date: through.date, time: through.time, zone, hour })
}

/** 指标名旁的算法说明：悬停、聚焦或点按（手机）时出现 */
function MetricHint(props: { readonly metric: string; readonly children: ReactNode }) {
  const [pinned, setPinned] = useState(false)
  return (
    <Tooltip
      content={<div className="grid max-w-72 gap-1 whitespace-normal">{props.children}</div>}
      side="bottom"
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

/** 待处理项（经 server function 序列化后的 AdminPendingItem） */
export type PendingRow = Omit<AdminPendingItem, 'search'> & {
  search?: Record<string, string | number | boolean>
}

export interface AdminDashboardViewProps {
  readonly range: DashboardRange
  readonly dashboard: AdminDashboard | null
  readonly pending: PendingRow[] | null
  readonly onRangeChange: (range: DashboardRange) => void
}

export function AdminDashboardView(props: AdminDashboardViewProps) {
  const retry = useRetry()
  const ranges: readonly DashboardRange[] = [7, 30, 90]
  const rangeLabels = {
    7: m.admin_dashboard_range_7(),
    30: m.admin_dashboard_range_30(),
    90: m.admin_dashboard_range_90(),
  }
  return (
    <AdminPage
      title={m.admin_overview()}
      actions={
        <RangeTabs
          label={m.admin_dashboard_range()}
          value={String(props.range)}
          onChange={(value) => props.onRangeChange(Number(value) as DashboardRange)}
          options={ranges.map((range) => ({ value: String(range), label: rangeLabels[range] }))}
        />
      }
    >
      <Pending items={props.pending} retry={retry} />
      {props.dashboard ? (
        <Metrics dashboard={props.dashboard} />
      ) : (
        <div className="rounded-lg border bg-card">
          <ErrorState size="inline" title={m.admin_dashboard_metrics_error()} retry={retry} />
        </div>
      )}
      {/* 读取失败时不写截止时间，免得误说成「暂无数据」 */}
      {props.dashboard ? (
        <p className="text-muted-foreground text-caption">
          {dashboardFooter(props.dashboard.dataThrough, templateConfig.admin.timeZone)}
        </p>
      ) : null}
    </AdminPage>
  )
}

function Pending(props: {
  readonly items: PendingRow[] | null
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
  return (
    <PendingStrip
      label={m.admin_dashboard_pending()}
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
}

function Metrics({ dashboard }: { readonly dashboard: AdminDashboard }) {
  const locale = getLocale()
  const currencies = currenciesOf(dashboard)
  const [selected, setCurrency] = useState(currencies[0] ?? 'USD')
  const currency = currencies.includes(selected) ? selected : (currencies[0] ?? 'USD')
  const factor = minorFactor(currency)
  const integer = new Intl.NumberFormat(locale, { maximumFractionDigits: 0 })
  const number = (value: number) => integer.format(Math.round(value))
  /** 主单位金额；整数时不带小数 */
  const money = (major: number, digits?: number) =>
    new Intl.NumberFormat(locale, {
      style: 'currency',
      currency,
      currencyDisplay: 'narrowSymbol',
      ...(digits !== undefined
        ? { maximumFractionDigits: digits, minimumFractionDigits: 0 }
        : Number.isInteger(major) && { maximumFractionDigits: 0, minimumFractionDigits: 0 }),
    }).format(major)
  const plural = new Intl.PluralRules(locale)
  const people = (count: number) =>
    plural.select(count) === 'one'
      ? m.admin_dashboard_people_one({ count: number(count) })
      : m.admin_dashboard_people_other({ count: number(count) })
  const percent = (ratio: number, digits = 0) =>
    new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: digits }).format(ratio)
  const dayTitle = new Intl.DateTimeFormat(locale, {
    month: 'short',
    day: 'numeric',
    weekday: 'short',
    timeZone: 'UTC',
  })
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

  // 每个时间段一份坐标点；90 天时一周一根柱子，提示写该周在区间内的起止日期
  const titled = dashboard.series.map((row) => ({
    row,
    tick: shortDate.format(at(row.start)),
    title:
      row.start === row.end
        ? dayTitle.format(at(row.start))
        : `${shortDate.format(at(row.start))} – ${shortDate.format(at(row.end))}`,
  }))
  const points = (values: (row: DashboardBucket) => number[]): ChartPoint[] =>
    titled.map(({ row, tick, title }) => ({ tick, title, values: values(row) }))

  // 收入柱高为净额：退款先从订阅段扣，不够再扣一次性段；净额为负时不画，提示里写明毛收入与退款
  const revenueRows = new Map<ChartPoint, DashboardBucket>()
  const revenuePoints = titled.map(({ row, tick, title }) => {
    const oneTime = pick(row.revenueOneTime, currency)
    const subscription = pick(row.revenueSubscription, currency)
    const refunds = pick(row.refunds, currency)
    const subscriptionNet = Math.max(0, subscription - refunds)
    const oneTimeNet = Math.max(0, oneTime - Math.max(0, refunds - subscription))
    const point = { tick, title, values: [oneTimeNet / factor, subscriptionNet / factor] }
    revenueRows.set(point, row)
    return point
  })
  const revenueValue = pick(kpis.revenue.value, currency)
  const revenuePrevious = pick(kpis.revenue.previous, currency)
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
          className="self-end"
          label={m.admin_dashboard_currency()}
          value={currency}
          onChange={setCurrency}
          options={currencies.map((code) => ({ value: code, label: code }))}
        />
      ) : null}
      <KpiGrid className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
        <KpiCard
          label={m.admin_dashboard_registrations()}
          labelAddon={
            <MetricHint metric={m.admin_dashboard_registrations()}>
              {m.admin_dashboard_registrations_hint()}
            </MetricHint>
          }
          value={number(kpis.registrations.value)}
          deltaLabel={vs}
          delta={formatDelta(kpis.registrations.value, kpis.registrations.previous, { locale })}
          noDelta={none}
          spark={kpis.registrations.spark}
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
          value={money(
            revenueValue / factor,
            Math.abs(revenueValue / factor) >= 1000 ? 0 : undefined,
          )}
          deltaLabel={vs}
          delta={formatDelta(revenueValue, revenuePrevious, { locale })}
          noDelta={none}
          spark={revenueSpark}
        />
        <KpiCard
          label={m.admin_dashboard_paying_users()}
          labelAddon={
            <MetricHint metric={m.admin_dashboard_paying_users()}>
              {m.admin_dashboard_paying_users_hint()}
            </MetricHint>
          }
          value={number(kpis.payingUsers.value)}
          deltaLabel={vs}
          delta={formatDelta(kpis.payingUsers.value, kpis.payingUsers.previous, { locale })}
          noDelta={none}
          spark={kpis.payingUsers.spark}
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
          delta={formatDelta(conversion.value, conversion.previous, { mode: 'points', locale })}
          deltaUnit={m.admin_dashboard_points()}
          noDelta={none}
          spark={conversion.spark}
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
          value={number(kpis.creditsConsumed.value)}
          deltaLabel={vs}
          delta={formatDelta(kpis.creditsConsumed.value, kpis.creditsConsumed.previous, {
            locale,
          })}
          noDelta={none}
          spark={kpis.creditsConsumed.spark}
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
          tooltip={(point) => (
            <div className="sc-tooltip-value">{people(point.values[0] ?? 0)}</div>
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
          series={[
            { label: m.admin_dashboard_one_time() },
            { label: m.admin_dashboard_subscription() },
          ]}
          points={revenuePoints}
          formatValue={(value) => money(value, 0)}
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
        />
        <FunnelCard
          title={m.admin_dashboard_funnel()}
          formatValue={number}
          emptyText={m.admin_dashboard_funnel_empty()}
          steps={[
            { label: m.admin_dashboard_funnel_registered(), value: funnel.registered },
            {
              label: m.admin_dashboard_funnel_activated(),
              value: funnel.activated,
              note: m.admin_dashboard_funnel_note({
                percent: percent(funnel.registered > 0 ? funnel.activated / funnel.registered : 0),
              }),
            },
            {
              label: m.admin_dashboard_funnel_paid(),
              value: funnel.paid,
              note: m.admin_dashboard_funnel_note({
                percent: percent(funnel.registered > 0 ? funnel.paid / funnel.registered : 0, 1),
              }),
            },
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

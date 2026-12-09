import {
  bucketByWeek,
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
import { useState } from 'react'
import { m } from '../../paraglide/messages.js'
import { getLocale } from '../../paraglide/runtime.js'
import { PreviewSection, Specimen } from './layout.tsx'

// 图表组件（openspec admin-charts-console tasks 2.4）：示例数据与新站空数据各一套，与设计稿副本
// admin-charts/Main、SiteDark、SiteMobile、SiteEmpty 对照。90 天按 ISO 周合并（bucketByWeek）。
// 样式 @saas/ui/charts.css 由 /dev/ui 路由的 head 引入。

type Range = '7' | '30' | '90'

interface Day {
  readonly date: string
  readonly signups: number
  readonly oneTime: number
  readonly subscription: number
  readonly used: number
  readonly granted: number
  readonly succeeded: number
  readonly failed: number
}

/** 截至这一天的示例数据（固定，截图可复现） */
const LAST_DAY = Date.UTC(2026, 11, 7)
const DAY_MS = 86_400_000

/** 固定种子的伪随机数，示例数据每次渲染相同 */
function random(seed: number) {
  let state = seed
  return () => {
    state = (state * 16807) % 2147483647
    return (state % 1000) / 1000
  }
}

/** 180 天示例数据：本期与上期各 90 天 */
function sampleDays(): Day[] {
  const r = random(11)
  return Array.from({ length: 180 }, (_, i) => {
    const weekend = i % 7 === 1 || i % 7 === 2 ? 0.7 : 1
    const grow = i / 180
    const wave = (base: number, amp: number) =>
      Math.max(0, Math.round((base * (0.6 + grow) + amp * (r() - 0.4)) * weekend))
    return {
      date: new Date(LAST_DAY - (179 - i) * DAY_MS).toISOString().slice(0, 10),
      signups: wave(7, 6),
      oneTime: wave(1800, 2600),
      subscription: wave(900, 1400),
      used: wave(300, 160),
      granted: wave(340, 240),
      succeeded: wave(38, 20),
      failed: Math.min(6, wave(2, 4)),
    }
  })
}

const SAMPLE = sampleDays()
const EMPTY: Day[] = SAMPLE.map((day) => ({
  date: day.date,
  signups: 0,
  oneTime: 0,
  subscription: 0,
  used: 0,
  granted: 0,
  succeeded: 0,
  failed: 0,
}))

const sum = (days: readonly Day[], key: keyof Omit<Day, 'date'>) =>
  days.reduce((total, day) => total + day[key], 0)

/** 示例的付款人数：按收入粗略换算（只为演示卡片） */
const payersOf = (days: readonly Day[]) =>
  Math.round((sum(days, 'oneTime') + sum(days, 'subscription')) / 9000)

function ChartsDemo({ days }: { readonly days: readonly Day[] }) {
  const [range, setRange] = useState<Range>('30')
  const locale = getLocale()
  const count = Number(range)
  const current = days.slice(-count)
  const previous = days.slice(-2 * count, -count)
  const number = (value: number) => new Intl.NumberFormat(locale).format(Math.round(value))
  // 金额以美元（主单位）作图与显示：纵轴取整档时不会落在零点几美分
  const money = (dollars: number) =>
    new Intl.NumberFormat(locale, {
      style: 'currency',
      currency: 'USD',
      maximumFractionDigits: 0,
    }).format(dollars)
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
  const at = (date: string) => new Date(`${date}T00:00:00Z`)

  // 7 / 30 天按天；90 天按 ISO 周合并（首尾不满 7 天的周照实际起止显示，画浅一档并在提示里写明含几天）
  const plural = new Intl.PluralRules(locale)
  const buckets =
    range === '90'
      ? bucketByWeek(current, (day) => day.date).map((week) => ({
          tick: shortDate.format(at(week.start)),
          title: `${shortDate.format(at(week.start))} – ${shortDate.format(at(week.end))}`,
          days: week.items,
          ...(week.days < 7 && {
            partialNote:
              plural.select(week.days) === 'one'
                ? m.ui_preview_charts_partial_week_one({ days: week.days })
                : m.ui_preview_charts_partial_week_other({ days: week.days }),
          }),
        }))
      : current.map((day) => ({
          tick: shortDate.format(at(day.date)),
          title: dayTitle.format(at(day.date)),
          days: [day],
        }))
  const points = (pick: (group: readonly Day[]) => number[]): ChartPoint[] =>
    buckets.map(({ days, ...bucket }) => ({ ...bucket, values: pick(days) }))
  const bucket = range === '90' ? m.ui_preview_charts_week() : m.ui_preview_charts_day()

  const signups = sum(current, 'signups')
  const revenue = sum(current, 'oneTime') + sum(current, 'subscription')
  const payers = payersOf(current)
  const conversion = signups > 0 ? payers / signups : null
  const previousSignups = sum(previous, 'signups')
  const previousConversion = previousSignups > 0 ? payersOf(previous) / previousSignups : null
  const succeeded = sum(current, 'succeeded')
  const failed = sum(current, 'failed')
  const created = Math.round(signups * 0.62)
  const spark = (key: keyof Omit<Day, 'date'>) => current.map((day) => day[key])
  const noDelta = m.ui_preview_charts_unknown()
  const vs = m.ui_preview_charts_vs_previous()
  const empty = signups === 0

  return (
    <div className="flex w-full min-w-0 flex-col gap-6">
      <RangeTabs
        className="self-end"
        label={m.ui_preview_charts_range()}
        value={range}
        onChange={setRange}
        options={[
          { value: '7', label: m.ui_preview_charts_range_7() },
          { value: '30', label: m.ui_preview_charts_range_30() },
          { value: '90', label: m.ui_preview_charts_range_90() },
        ]}
      />
      <PendingStrip
        label={m.ui_preview_charts_pending()}
        unknownText={m.ui_preview_charts_unknown()}
        items={[
          {
            id: 'refunds',
            label: m.ui_preview_charts_pending_refunds(),
            count: empty ? 0 : 2,
            href: '#charts',
          },
          {
            id: 'reports',
            label: m.ui_preview_charts_pending_reports(),
            count: 0,
            href: '#charts',
          },
          {
            id: 'review',
            label: m.ui_preview_charts_pending_review(),
            count: empty ? 0 : 1,
            href: '#charts',
          },
          {
            id: 'confirm',
            label: m.ui_preview_charts_pending_confirm(),
            count: 0,
            href: '#charts',
          },
        ]}
      />
      <KpiGrid className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
        <KpiCard
          label={m.ui_preview_charts_signups()}
          value={number(signups)}
          deltaLabel={vs}
          delta={formatDelta(signups, previousSignups, { locale })}
          noDelta={noDelta}
          spark={spark('signups')}
        />
        <KpiCard
          label={m.ui_preview_charts_revenue()}
          value={money(revenue / 100)}
          deltaLabel={vs}
          delta={formatDelta(revenue, sum(previous, 'oneTime') + sum(previous, 'subscription'), {
            locale,
          })}
          noDelta={noDelta}
          spark={spark('oneTime')}
        />
        <KpiCard
          label={m.ui_preview_charts_payers()}
          value={number(payers)}
          deltaLabel={vs}
          delta={formatDelta(payers, payersOf(previous), { locale })}
          noDelta={noDelta}
          spark={spark('subscription')}
        />
        <KpiCard
          label={m.ui_preview_charts_conversion()}
          value={conversion === null ? noDelta : percent(conversion, 1)}
          deltaLabel={vs}
          delta={formatDelta(conversion, previousConversion, { mode: 'points', locale })}
          deltaUnit={m.ui_preview_charts_points()}
          noDelta={noDelta}
          spark={spark('failed')}
        />
        <KpiCard
          label={m.ui_preview_charts_credits_used()}
          value={number(sum(current, 'used'))}
          deltaLabel={vs}
          delta={formatDelta(sum(current, 'used'), sum(previous, 'used'), { locale })}
          noDelta={noDelta}
          spark={spark('used')}
        />
      </KpiGrid>
      <div className="grid gap-4 lg:grid-cols-2">
        <StackedBarChart
          title={m.ui_preview_charts_signups()}
          alt={m.ui_preview_charts_signups_alt({ bucket, days: count, total: number(signups) })}
          emptyText={m.ui_preview_charts_signups_empty()}
          series={[{ label: m.ui_preview_charts_signups() }]}
          points={points((group) => [group.reduce((t, d) => t + d.signups, 0)])}
          formatValue={number}
          tooltip={(point) => (
            <div className="sc-tooltip-value">
              {m.ui_preview_charts_people({ count: number(point.values[0] ?? 0) })}
            </div>
          )}
        />
        <StackedBarChart
          title={m.ui_preview_charts_revenue_title()}
          alt={m.ui_preview_charts_revenue_alt({
            bucket,
            days: count,
            total: money(revenue / 100),
          })}
          emptyText={m.ui_preview_charts_revenue_empty()}
          series={[
            { label: m.ui_preview_charts_one_time() },
            { label: m.ui_preview_charts_subscription() },
          ]}
          points={points((group) => [
            group.reduce((t, d) => t + d.oneTime, 0) / 100,
            group.reduce((t, d) => t + d.subscription, 0) / 100,
          ])}
          formatValue={money}
        />
        <DualLineChart
          title={m.ui_preview_charts_credits()}
          alt={m.ui_preview_charts_credits_alt({ bucket, days: count })}
          emptyText={m.ui_preview_charts_credits_empty()}
          series={[{ label: m.ui_preview_charts_used() }, { label: m.ui_preview_charts_granted() }]}
          points={points((group) => [
            group.reduce((t, d) => t + d.used, 0),
            group.reduce((t, d) => t + d.granted, 0),
          ])}
          formatValue={number}
        />
        <StackedBarChart
          title={m.ui_preview_charts_generations()}
          alt={m.ui_preview_charts_generations_alt({ bucket, days: count })}
          emptyText={m.ui_preview_charts_generations_empty()}
          series={[
            { label: m.ui_preview_charts_succeeded() },
            { label: m.ui_preview_charts_failed() },
          ]}
          legendExtra={
            <span>
              {m.ui_preview_charts_success_rate()}{' '}
              <span className="sc-strong sc-num">
                {succeeded + failed > 0 ? percent(succeeded / (succeeded + failed), 1) : noDelta}
              </span>
            </span>
          }
          points={points((group) => [
            group.reduce((t, d) => t + d.succeeded, 0),
            group.reduce((t, d) => t + d.failed, 0),
          ])}
          formatValue={number}
        />
        <FunnelCard
          title={m.ui_preview_charts_funnel()}
          formatValue={number}
          emptyText={m.ui_preview_charts_funnel_empty()}
          steps={[
            { label: m.ui_preview_charts_funnel_signed_up(), value: signups },
            {
              label: m.ui_preview_charts_funnel_created(),
              value: created,
              note: m.ui_preview_charts_funnel_note({ percent: percent(0.62) }),
            },
            {
              label: m.ui_preview_charts_funnel_paid(),
              value: payers,
              note: m.ui_preview_charts_funnel_note({
                percent: percent(created > 0 ? payers / created : 0),
              }),
            },
          ]}
        />
        <RetentionTable
          title={m.ui_preview_charts_retention()}
          cohortHeader={m.ui_preview_charts_cohort()}
          sizeHeader={m.ui_preview_charts_cohort_size()}
          weekHeaders={[1, 2, 3, 4].map((n) => m.ui_preview_charts_week_n({ n }))}
          formatRatio={(ratio) => percent(ratio)}
          formatSize={number}
          emptyText={m.ui_preview_charts_retention_empty()}
          rows={
            empty
              ? []
              : [
                  { start: '2026-11-09', size: 41, weeks: [0.46, 0.31, 0.24, 0.19] },
                  { start: '2026-11-16', size: 52, weeks: [0.49, 0.33, 0.27, null] },
                  { start: '2026-11-23', size: 58, weeks: [0.52, 0.36, null, null] },
                  { start: '2026-11-30', size: 63, weeks: [0.44, null, null, null] },
                ].map((row) => ({
                  cohort: `${shortDate.format(at(row.start))} – ${shortDate.format(new Date(at(row.start).getTime() + 6 * DAY_MS))}`,
                  size: row.size,
                  weeks: row.weeks,
                }))
          }
        />
      </div>
    </div>
  )
}

export function ChartsSection() {
  return (
    <PreviewSection
      id="charts"
      title="KpiCard · StackedBarChart · DualLineChart · FunnelCard · RetentionTable · PendingStrip · RangeTabs"
      description={m.ui_preview_charts_desc()}
    >
      <Specimen label={m.ui_preview_charts_sample()} wide className="block bg-background">
        <ChartsDemo days={SAMPLE} />
      </Specimen>
      <Specimen label={m.ui_preview_charts_empty()} wide className="block bg-background">
        <ChartsDemo days={EMPTY} />
      </Specimen>
    </PreviewSection>
  )
}

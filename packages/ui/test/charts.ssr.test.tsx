// @vitest-environment node
import { renderToString } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import {
  DualLineChart,
  FunnelCard,
  KpiCard,
  PendingStrip,
  RangeTabs,
  RetentionTable,
  StackedBarChart,
} from '../src/charts/index.ts'

// 图表在服务端渲染（后台概况 SSR）时不访问浏览器 API；提示框初始为空的播报区
describe('charts SSR', () => {
  it('全部组件可在服务端渲染', () => {
    const points = [
      { tick: '12/01', title: 'Dec 1', values: [3, 1] },
      { tick: '12/02', title: 'Dec 2', values: [5, 0] },
    ]
    const html = renderToString(
      <>
        <RangeTabs
          label="range-group"
          value="7"
          options={[{ value: '7', label: 'range-7' }]}
          onChange={() => {}}
        />
        <PendingStrip
          label="pending-strip"
          unknownText="—"
          items={[{ id: 'a', label: 'pending-refunds', count: 1, href: '/a' }]}
        />
        <KpiCard
          label="chart-signups"
          value="8"
          deltaLabel="vs"
          delta={null}
          noDelta="—"
          spark={[1, 2]}
        />
        <StackedBarChart
          title="chart-signups"
          alt="Daily sign-ups"
          emptyText="empty-x"
          series={[{ label: 'A' }, { label: 'B' }]}
          points={points}
          formatValue={String}
        />
        <DualLineChart
          title="chart-credits"
          alt="chart-credits"
          emptyText="empty-x"
          series={[{ label: 'series-used' }, { label: 'series-granted' }]}
          points={points}
          formatValue={String}
        />
        <FunnelCard
          title="chart-funnel"
          steps={[{ label: 'step-signed-up', value: 8 }]}
          formatValue={String}
          emptyText="empty-x"
        />
        <RetentionTable
          title="chart-retention"
          cohortHeader="col-cohort"
          sizeHeader="col-size"
          weekHeaders={['W1']}
          rows={[{ cohort: 'w', size: 8, weeks: [0.5] }]}
          formatRatio={String}
          formatSize={String}
          emptyText="empty-x"
        />
      </>,
    )
    expect(html).toContain('class="sc-card"')
    expect(html).toContain('aria-label="Daily sign-ups"')
    expect(html).toContain('sc-cell-6')
    expect(html).toMatch(/role="status" class="sc-sr-only"><\/div>/)
  })
})

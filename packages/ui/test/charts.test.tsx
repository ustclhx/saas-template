import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { linePaths, stackedBarPaths, tickIndexes, tooltipLeft } from '../src/charts/chart.tsx'
import {
  bucketByWeek,
  type ChartPoint,
  DualLineChart,
  FunnelCard,
  formatDelta,
  isoWeekStart,
  KpiCard,
  KpiGrid,
  niceMax,
  PendingStrip,
  RangeTabs,
  RetentionTable,
  retentionStep,
  StackedBarChart,
  seriesTone,
} from '../src/charts/index.ts'

// openspec admin-charts-console tasks.md 2.2：图表组件与纯函数

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const days = (values: readonly (readonly number[])[]): ChartPoint[] =>
  values.map((v, i) => ({ tick: `12/0${i + 1}`, title: `Dec ${i + 1}`, values: v }))

describe('tickIndexes', () => {
  it('7 个点以内每个点都标刻度（7 天每根柱下都有日期），更多时最多 5 个且首尾都在', () => {
    expect(tickIndexes(7)).toEqual([0, 1, 2, 3, 4, 5, 6])
    expect(tickIndexes(3)).toEqual([0, 1, 2])
    const ticks = tickIndexes(30)
    expect(ticks).toHaveLength(5)
    expect(ticks[0]).toBe(0)
    expect(ticks.at(-1)).toBe(29)
  })
})

describe('niceMax', () => {
  it('留出 8% 空间后取好看的整数档', () => {
    expect(niceMax(11)).toBe(12)
    expect(niceMax(9)).toBe(10)
    expect(niceMax(74)).toBe(80)
    expect(niceMax(560)).toBe(800)
    expect(niceMax(0.5)).toBe(0.6)
    expect(niceMax(1000)).toBe(1200)
  })

  it('没有数据、0 与负数时为 4（坐标框照常画出）', () => {
    expect(niceMax(0)).toBe(4)
    expect(niceMax(-3)).toBe(4)
    expect(niceMax(Number.NaN)).toBe(4)
  })
})

describe('bucketByWeek', () => {
  it('按 ISO 周（周一开始）分桶，首尾不满 7 天时起止为实际日期', () => {
    // 2026-11-04 是周三；2026-11-16 是周一
    const dates = Array.from({ length: 13 }, (_, i) =>
      new Date(Date.UTC(2026, 10, 4 + i)).toISOString().slice(0, 10),
    )
    const buckets = bucketByWeek(dates, (d) => d)
    expect(buckets.map(({ start, end, days: n }) => [start, end, n])).toEqual([
      ['2026-11-04', '2026-11-08', 5],
      ['2026-11-09', '2026-11-15', 7],
      ['2026-11-16', '2026-11-16', 1],
    ])
    expect(buckets[1]?.items).toHaveLength(7)
  })

  it('周日归入它所在的那一周；接受带时间的 ISO 字符串', () => {
    expect(isoWeekStart('2026-11-15')).toBe('2026-11-09')
    expect(isoWeekStart('2026-11-16T23:00:00Z')).toBe('2026-11-16')
    expect(bucketByWeek([], (d: string) => d)).toEqual([])
  })

  it('日期格式不对时报错', () => {
    expect(() => isoWeekStart('yesterday')).toThrow(RangeError)
  })
})

describe('formatDelta', () => {
  it('相对变化：10% 以上取整，以下保留一位，负号为数学减号', () => {
    expect(formatDelta(118, 100)).toEqual({ direction: 'up', text: '+18%' })
    expect(formatDelta(95.4, 100)).toEqual({ direction: 'down', text: '−4.6%' })
    expect(formatDelta(100, 100)).toEqual({ direction: 'flat', text: '0%' })
    expect(formatDelta(2500, 1000)).toEqual({ direction: 'up', text: '+150%' })
  })

  it('上期为 0 或缺数据时为 null', () => {
    expect(formatDelta(5, 0)).toBeNull()
    expect(formatDelta(null, 3)).toBeNull()
    expect(formatDelta(3, null)).toBeNull()
  })

  it('百分点：两个比率之差，单位由调用方加', () => {
    expect(formatDelta(0.049, 0.053, { mode: 'points' })).toEqual({
      direction: 'down',
      text: '−0.4',
    })
    expect(formatDelta(0.05, 0, { mode: 'points' })).toEqual({ direction: 'up', text: '+5' })
  })
})

describe('StackedBarChart / DualLineChart', () => {
  const series = [{ label: 'series-a' }, { label: 'series-b' }]
  const format = (n: number) => `$${n}`

  it('键盘聚焦后方向键逐个显示日期和数值提示', () => {
    render(
      <StackedBarChart
        title="chart-revenue"
        alt="Daily revenue, total $60"
        emptyText="No revenue yet"
        series={series}
        points={days([
          [10, 5],
          [20, 0],
          [15, 10],
        ])}
        formatValue={format}
      />,
    )
    const plot = screen.getByRole('group', { name: 'Daily revenue, total $60' })
    expect(plot.tabIndex).toBe(0)
    act(() => plot.focus())
    // 聚焦时先显示最近一天
    const status = within(plot).getByRole('status')
    expect(status.textContent).toContain('Dec 3')
    expect(status.textContent).toContain('$15')
    fireEvent.keyDown(plot, { key: 'ArrowLeft' })
    expect(status.textContent).toContain('Dec 2')
    expect(status.textContent).toContain('series-b$0')
    fireEvent.keyDown(plot, { key: 'Home' })
    expect(status.textContent).toContain('Dec 1')
    fireEvent.keyDown(plot, { key: 'ArrowLeft' })
    expect(status.textContent).toContain('Dec 1')
    fireEvent.keyDown(plot, { key: 'End' })
    expect(status.textContent).toContain('Dec 3')
    fireEvent.keyDown(plot, { key: 'Escape' })
    expect(status.textContent).toBe('')
    act(() => plot.blur())
    expect(status.textContent).toBe('')
  })

  it('触屏点按按坐标选点（不是聚焦默认的最后一点）', () => {
    render(
      <StackedBarChart
        title="chart-revenue"
        alt="Daily revenue"
        emptyText="No revenue yet"
        series={series}
        points={days([
          [10, 5],
          [20, 0],
          [15, 10],
          [5, 5],
        ])}
        formatValue={format}
      />,
    )
    const plot = screen.getByRole('group', { name: 'Daily revenue' })
    vi.spyOn(plot, 'getBoundingClientRect').mockReturnValue(
      DOMRect.fromRect({ x: 0, y: 0, width: 400, height: 180 }),
    )
    const status = within(plot).getByRole('status')
    // 点按左端第一天：按下 → 抬手（选点）→ 离开 → 聚焦，离开与聚焦都不改选中的点
    fireEvent.pointerDown(plot, { clientX: 10, pointerType: 'touch' })
    expect(status.textContent).toBe('')
    fireEvent.pointerUp(plot, { clientX: 10, pointerType: 'touch' })
    fireEvent.pointerLeave(plot, { pointerType: 'touch' })
    act(() => plot.focus())
    expect(status.textContent).toContain('Dec 1')
    fireEvent.pointerDown(plot, { clientX: 390, pointerType: 'touch' })
    fireEvent.pointerUp(plot, { clientX: 390, pointerType: 'touch' })
    expect(status.textContent).toContain('Dec 4')
    // 已聚焦时鼠标离开，提示保留到失焦
    fireEvent.pointerLeave(plot, { pointerType: 'mouse' })
    expect(status.textContent).toContain('Dec 4')
  })

  it('触屏在图上滑动页面（浏览器取消指针）时不选点、不留提示，已选的点保持不变', () => {
    render(
      <StackedBarChart
        title="chart-revenue"
        alt="Daily revenue"
        emptyText="No revenue yet"
        series={series}
        points={days([
          [10, 5],
          [20, 0],
          [15, 10],
        ])}
        formatValue={format}
      />,
    )
    const plot = screen.getByRole('group', { name: 'Daily revenue' })
    vi.spyOn(plot, 'getBoundingClientRect').mockReturnValue(
      DOMRect.fromRect({ x: 0, y: 0, width: 300, height: 180 }),
    )
    const status = within(plot).getByRole('status')
    const swipe = (clientX: number) => {
      fireEvent.pointerDown(plot, { clientX, pointerType: 'touch' })
      fireEvent.pointerMove(plot, { clientX, pointerType: 'touch' })
      fireEvent.pointerCancel(plot, { clientX, pointerType: 'touch' })
      fireEvent.pointerLeave(plot, { pointerType: 'touch' })
    }
    swipe(290)
    expect(status.textContent).toBe('')
    // 先点按第一天，再从第三天上滑过：仍显示第一天
    fireEvent.pointerDown(plot, { clientX: 10, pointerType: 'touch' })
    fireEvent.pointerUp(plot, { clientX: 10, pointerType: 'touch' })
    expect(status.textContent).toContain('Dec 1')
    swipe(290)
    expect(status.textContent).toContain('Dec 1')
  })

  it('提示开着时坐标区变窄（窗口缩放），按新宽度重新定位', () => {
    const observers: (() => void)[] = []
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: () => void) {
          observers.push(callback)
        }
        observe() {}
        disconnect() {}
      },
    )
    let plotWidth = 1000
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.dataset.slot === 'chart-plot' ? plotWidth : 0
    })
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.getAttribute('role') === 'status' ? 180 : 0
    })
    render(
      <StackedBarChart
        title="chart-revenue"
        alt="Daily revenue"
        emptyText="No revenue yet"
        series={series}
        points={days([
          [10, 5],
          [20, 0],
          [15, 10],
          [5, 5],
        ])}
        formatValue={format}
      />,
    )
    const plot = screen.getByRole('group', { name: 'Daily revenue' })
    const status = within(plot).getByRole('status')
    act(() => plot.focus())
    fireEvent.keyDown(plot, { key: 'Home' })
    // 第 2 点（37.5%）：1000 宽时放参考线右侧 375 + 8
    fireEvent.keyDown(plot, { key: 'ArrowRight' })
    expect(status.style.left).toBe('383px')
    // 换点不重建观察器；宽度没变的回调（如建立时的首次回调）不关掉换点的位置过渡
    expect(observers).toHaveLength(1)
    act(() => {
      for (const callback of observers) callback()
    })
    expect(status.hasAttribute('data-instant')).toBe(false)
    plotWidth = 270
    act(() => {
      for (const callback of observers) callback()
    })
    // 270 宽：参考线 101.25，右侧放不下（101.25 + 8 + 180 > 270），左侧也不够，贴右端 90；直接跳过去
    expect(status.style.left).toBe('90px')
    expect(status.hasAttribute('data-instant')).toBe(true)
    vi.unstubAllGlobals()
  })

  it('提示框先放参考线右侧，放不下翻到左侧，两边都不够时贴住坐标区一端，不超出坐标区', () => {
    expect(tooltipLeft(40, 100, 300)).toBe(48)
    expect(tooltipLeft(250, 100, 300)).toBe(142)
    // 390 宽手机上坐标区约 270，参考线在中间偏右、提示 180 宽：两边都放不下，贴右端
    expect(tooltipLeft(150, 180, 270)).toBe(90)
    // 提示比坐标区还宽（换行前的极端情况）：从左端开始
    expect(tooltipLeft(150, 400, 270)).toBe(0)
  })

  it('堆叠柱的非零小值在比例悬殊时也画出来，缝隙不吞掉柱段', () => {
    for (const values of [
      [100, 1],
      [1000, 1],
      [1, 1],
      [1, 100],
    ]) {
      const paths = stackedBarPaths([{ tick: 't', title: 't', values }], 2, 1200)
      expect(paths.every((d) => d.length > 0)).toBe(true)
    }
    // 为 0 的系列不画
    expect(stackedBarPaths([{ tick: 't', title: 't', values: [3, 0] }], 2, 4)[1]).toBe('')
  })

  it('不完整的点：柱子另画浅一档的一层，提示框标题下显示调用方给的说明', () => {
    const points: ChartPoint[] = [
      ...days([
        [5, 2],
        [6, 1],
      ]),
      { tick: '12/03', title: 'Dec 3', values: [1, 0], partialNote: 'partial-note-x' },
    ]
    // 完整层不画最后一点，浅色层只画最后一点
    const full = stackedBarPaths(points, 2, 8)
    const partial = stackedBarPaths(points, 2, 8, true)
    expect(full[0]?.match(/M/g)).toHaveLength(2)
    expect(partial[0]?.match(/M/g)).toHaveLength(1)
    expect(partial[1]).toBe('')

    const { container } = render(
      <StackedBarChart
        title="chart-weekly"
        alt="chart-weekly-alt"
        emptyText="chart-weekly-empty"
        series={series}
        points={points}
        formatValue={format}
      />,
    )
    const light = container.querySelectorAll('path[data-partial]')
    expect(light).toHaveLength(1)
    expect(light[0]?.getAttribute('class')).toBe('sc-bar-partial sc-bar-partial-1')
    const plot = screen.getByRole('group', { name: 'chart-weekly-alt' })
    act(() => plot.focus())
    // 键盘聚焦默认选最后一点：说明在标题与数值之间
    const status = within(plot).getByRole('status')
    expect(status.querySelector('[data-slot="chart-partial-note"]')?.textContent).toBe(
      'partial-note-x',
    )
    expect(status.textContent).toBe('Dec 3partial-note-xseries-a$1series-b$0')
    fireEvent.keyDown(plot, { key: 'ArrowLeft' })
    expect(status.querySelector('[data-slot="chart-partial-note"]')).toBeNull()
  })

  it('折线连到不完整点的线段画虚线，其余连成一条实线；首尾都不完整时两头都是虚线', () => {
    const point = (value: number, partialNote?: string): ChartPoint => ({
      tick: 't',
      title: 't',
      values: [value],
      ...(partialNote && { partialNote }),
    })
    const tail = linePaths([point(1), point(2), point(3), point(0, 'x')], 0, 4)
    expect(tail.solid.match(/M/g)).toHaveLength(1)
    expect(tail.solid.match(/L/g)).toHaveLength(2)
    expect(tail.dashed.match(/M/g)).toHaveLength(1)
    const both = linePaths([point(1, 'x'), point(2), point(3), point(0, 'x')], 0, 4)
    expect(both.solid.match(/L/g)).toHaveLength(1)
    expect(both.dashed.match(/M/g)).toHaveLength(2)
    expect(linePaths([point(1), point(2)], 0, 4).dashed).toBe('')

    const { container } = render(
      <DualLineChart
        title="chart-credits"
        alt="chart-credits-alt"
        emptyText="chart-credits-empty"
        series={series}
        points={[point(1), point(2), point(0, 'x')].map((p) => ({
          ...p,
          values: [p.values[0] ?? 0, 1],
        }))}
        formatValue={format}
      />,
    )
    const dashed = container.querySelectorAll('path[data-partial]')
    expect(dashed).toHaveLength(2)
    expect(dashed[0]?.getAttribute('class')).toContain('sc-line-partial')
  })

  it('双线图只有一个点时不经交互也画出各系列的点', () => {
    const { container } = render(
      <DualLineChart
        title="chart-credits"
        alt="chart-credits-alt"
        emptyText="chart-credits-empty"
        series={series}
        points={days([[10, 4]])}
        formatValue={format}
      />,
    )
    expect(container.querySelectorAll('[data-slot="chart-single-dot"]')).toHaveLength(2)
  })

  it('一个系列时提示只显示数值，可由调用方自定义', () => {
    render(
      <StackedBarChart
        title="chart-signups"
        alt="Daily sign-ups"
        emptyText="empty-x"
        series={[{ label: 'chart-signups' }]}
        points={days([[3], [8]])}
        formatValue={String}
        tooltip={(point) => `${point.values[0]} people`}
      />,
    )
    const plot = screen.getByRole('group', { name: 'Daily sign-ups' })
    act(() => plot.focus())
    expect(within(plot).getByRole('status').textContent).toBe('Dec 28 people')
    // 只有一个系列时没有图例
    expect(document.querySelector('.sc-legend')).toBeNull()
  })

  it('空数据保留坐标框并居中显示空状态文字，不可聚焦', () => {
    const { container } = render(
      <DualLineChart
        title="chart-credits"
        alt="Credits used and granted"
        emptyText="No credit changes yet"
        series={[{ label: 'series-used' }, { label: 'series-granted' }]}
        points={days([
          [0, 0],
          [0, 0],
        ])}
        formatValue={String}
      />,
    )
    expect(screen.getByText('No credit changes yet')).toBeTruthy()
    // 坐标框：网格线与 0 / 2 / 4 刻度仍在，没有折线
    expect(container.querySelector('.sc-grid')).not.toBeNull()
    expect(container.querySelector('.sc-line')).toBeNull()
    expect(container.querySelector('.sc-yaxis')?.textContent).toBe('420')
    expect(screen.getByRole('group', { name: 'Credits used and granted' }).tabIndex).toBe(-1)
    // 没有点时同样
    cleanup()
    render(
      <StackedBarChart
        title="x"
        alt="y"
        emptyText="empty-y"
        series={[{ label: 'a' }]}
        points={[]}
        formatValue={String}
      />,
    )
    expect(screen.getByText('empty-y')).toBeTruthy()
  })

  it('纵轴用 formatAxis（紧凑写法），提示仍用 formatValue', () => {
    const { container } = render(
      <StackedBarChart
        title="chart-axis"
        alt="axis-alt"
        emptyText="empty-axis"
        series={[{ label: 'a' }]}
        points={days([[2_000_000_000], [1]])}
        formatValue={(value) => `full-${value}`}
        formatAxis={(value) => `short-${value / 1e9}`}
      />,
    )
    expect(container.querySelector('.sc-yaxis')?.textContent).toBe('short-3short-1.5short-0')
    act(() => screen.getByRole('group', { name: 'axis-alt' }).focus())
    expect(screen.getByRole('status').textContent).toContain('full-1')
  })

  it('empty={false} 时柱高全为 0 也不显示空状态，仍可聚焦看提示（只有退款的日子）', () => {
    render(
      <StackedBarChart
        title="chart-revenue"
        alt="revenue-alt"
        emptyText="empty-revenue"
        empty={false}
        series={[{ label: 'a' }, { label: 'b' }]}
        points={days([
          [0, 0],
          [0, 0],
        ])}
        formatValue={String}
        tooltip={(point) => <span>refund-{point.title}</span>}
      />,
    )
    expect(screen.queryByText('empty-revenue')).toBeNull()
    const plot = screen.getByRole('group', { name: 'revenue-alt' })
    expect(plot.tabIndex).toBe(0)
    act(() => plot.focus())
    expect(screen.getByText('refund-Dec 2')).toBeTruthy()
  })

  it('seriesTone：前 4 个系列实色（1–4），第 5 个起四色循环加斜纹', () => {
    expect([0, 1, 2, 3, 4, 5, 6, 7].map(seriesTone)).toEqual([
      { color: 1, hatch: false },
      { color: 2, hatch: false },
      { color: 3, hatch: false },
      { color: 4, hatch: false },
      { color: 1, hatch: true },
      { color: 2, hatch: true },
      { color: 3, hatch: true },
      { color: 4, hatch: true },
    ])
  })

  it('横轴最多 5 个刻度，首尾必含；前 4 个系列实色，第 5 个系列起加斜纹', () => {
    const fourSeries = [{ label: 'A' }, { label: 'B' }, { label: 'C' }, { label: 'D' }]
    const { container, rerender } = render(
      <StackedBarChart
        title="Sign-ups by site"
        alt="by site"
        emptyText="empty-x"
        series={fourSeries}
        points={Array.from({ length: 30 }, (_, i) => ({
          tick: `t${i}`,
          title: `d${i}`,
          values: [1, 2, 3, 4],
        }))}
        formatValue={String}
      />,
    )
    const ticks = [...container.querySelectorAll('.sc-tick')].map((t) => t.textContent)
    expect(ticks).toEqual(['t0', 't7', 't15', 't22', 't29'])
    expect(container.querySelectorAll('pattern')).toHaveLength(0)
    expect(container.querySelectorAll('.sc-legend .sc-hatch')).toHaveLength(0)
    expect([1, 2, 3, 4].every((n) => container.querySelector(`.sc-bar-${n}`) !== null)).toBe(true)

    rerender(
      <StackedBarChart
        title="Sign-ups by site"
        alt="by site"
        emptyText="empty-x"
        series={[...fourSeries, { label: 'E' }]}
        points={[
          { tick: 't0', title: 'd0', values: [1, 2, 3, 4, 5] },
          { tick: 't1', title: 'd1', values: [1, 2, 3, 4, 5], partialNote: 'partial-x' },
        ]}
        formatValue={String}
      />,
    )
    expect(container.querySelectorAll('pattern')).toHaveLength(1)
    expect(container.querySelector('pattern rect')?.getAttribute('class')).toBe('sc-hatch-ground-1')
    expect(container.querySelectorAll('.sc-legend .sc-hatch')).toHaveLength(1)
    expect(
      [...container.querySelectorAll('path[data-partial]')].map((el) => el.getAttribute('class')),
    ).toEqual([
      'sc-bar-partial sc-bar-partial-1',
      'sc-bar-partial sc-bar-partial-2',
      'sc-bar-partial sc-bar-partial-3',
      'sc-bar-partial sc-bar-partial-4',
      'sc-bar-partial sc-bar-partial-1 sc-bar-partial-hatch',
    ])
  })
})

describe('KpiCard', () => {
  it('上升为好时涨用成功色、跌用危险色；无可比数据显示占位', () => {
    const { rerender } = render(
      <KpiCard
        label="chart-signups"
        value="223"
        deltaLabel="kpi-vs"
        delta={formatDelta(223, 189)}
        noDelta="—"
        spark={[1, 3, 2]}
      />,
    )
    expect(screen.getByText('+18%').className).toContain('sc-delta-good')
    rerender(
      <KpiCard
        label="kpi-conversion"
        value="4.9%"
        deltaLabel="kpi-vs"
        delta={formatDelta(0.049, 0.053, { mode: 'points' })}
        deltaUnit="pts"
        noDelta="—"
      />,
    )
    expect(screen.getByText('−0.4 pts').className).toContain('sc-delta-bad')
    rerender(
      <KpiCard
        label="pending-refunds"
        value="1"
        deltaLabel="kpi-vs"
        delta={formatDelta(1, 2)}
        goodWhen="down"
        noDelta="—"
      />,
    )
    expect(screen.getByText('−50%').className).toContain('sc-delta-good')
    rerender(<KpiCard label="x" value="0" deltaLabel="kpi-vs" delta={null} noDelta="—" />)
    expect(screen.getByText('—').className).toBe('sc-delta')
  })
})

describe('KpiGrid', () => {
  // jsdom 没有排版：底栏宽 122，变化文字不换行时宽 60，含 long 的为 100（60 + 8 + 48 ≤ 122 < 100 + 8 + 48）
  function mockLayout() {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.classList.contains('sc-kpi-foot') ? 122 : 0
    })
    vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.textContent?.includes('long') ? 100 : 60
    })
  }
  const card = (deltaLabel: string) => (
    <KpiCard
      key={deltaLabel}
      label="chart-signups"
      value="1"
      deltaLabel={deltaLabel}
      delta={formatDelta(2, 1)}
      noDelta="—"
      spark={[1, 2]}
    />
  )

  it('每张卡片的变化文字与最短走势线都放得下时整组同行，有一张放不下就整组换行', () => {
    mockLayout()
    const { container, rerender } = render(<KpiGrid>{[card('kpi-vs'), card('kpi-vs-2')]}</KpiGrid>)
    const grid = container.querySelector('[data-slot="kpi-grid"]') as HTMLElement
    expect(grid.hasAttribute('data-kpi-stack')).toBe(false)
    rerender(<KpiGrid>{[card('kpi-vs'), card('kpi-vs-long')]}</KpiGrid>)
    expect(grid.hasAttribute('data-kpi-stack')).toBe(true)
    expect(grid.hasAttribute('data-kpi-measure')).toBe(false)
  })
})

describe('FunnelCard / RetentionTable / PendingStrip / RangeTabs', () => {
  it('漏斗按第一步的比例画横条；第一步为 0 时显示空状态', () => {
    const { container, rerender } = render(
      <FunnelCard
        title="chart-funnel"
        steps={[
          { label: 'step-signed-up', value: 200 },
          { label: 'step-created', value: 50, note: '25% of previous' },
        ]}
        formatValue={String}
        emptyText="No sign-ups"
      />,
    )
    const bars = [...container.querySelectorAll<HTMLElement>('.sc-funnel-bar')]
    expect(bars.map((bar) => bar.style.width)).toEqual(['100%', '25%'])
    // 说明与数字分开，放不下时整体换到下一行
    expect(screen.getByText('25% of previous').className).toContain('sc-funnel-note')
    rerender(
      <FunnelCard
        title="chart-funnel"
        steps={[{ label: 'step-signed-up', value: 0 }]}
        formatValue={String}
        emptyText="No sign-ups"
      />,
    )
    expect(screen.getByText('No sign-ups')).toBeTruthy()
  })

  it('漏斗某一步为 null（未核实）时显示占位、不画条，不当成 0', () => {
    const { container } = render(
      <FunnelCard
        title="chart-funnel"
        steps={[
          { label: 'step-signed-up', value: 200 },
          { label: 'step-paid', value: null },
        ]}
        formatValue={String}
        emptyText="No sign-ups"
        noValue="n/a"
      />,
    )
    expect(screen.getByText('n/a')).toBeTruthy()
    expect(screen.queryByText('0')).toBeNull()
    const bars = [...container.querySelectorAll<HTMLElement>('.sc-funnel-bar')]
    expect(bars.map((bar) => bar.style.width)).toEqual(['100%', '0%'])
  })

  it('留存格按 9 个百分点一档取蓝阶，未过完的周留空', () => {
    expect([0, 0.08, 0.09, 0.24, 0.31, 0.44, 0.46, 1].map(retentionStep)).toEqual([
      1, 1, 2, 3, 4, 5, 6, 6,
    ])
    const { container } = render(
      <RetentionTable
        title="chart-retention"
        cohortHeader="col-cohort"
        sizeHeader="col-size"
        weekHeaders={['W1', 'W2']}
        rows={[{ cohort: '11/09 – 11/15', size: 41, weeks: [0.46, null] }]}
        formatRatio={(r) => `${Math.round(r * 100)}%`}
        formatSize={String}
        emptyText="Not enough data"
      />,
    )
    const cells = [...container.querySelectorAll('tbody td.sc-cell')]
    expect(cells.map((c) => [c.className, c.textContent])).toEqual([
      ['sc-cell sc-cell-6', '46%'],
      ['sc-cell', ''],
    ])
    expect(screen.getByRole('rowheader', { name: '11/09 – 11/15' })).toBeTruthy()
  })

  it('留存表可横向滚动且右边还有列时右缘渐隐，滚到头后去掉', () => {
    vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(400)
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(300)
    const { container } = render(
      <RetentionTable
        title="chart-retention"
        cohortHeader="col-cohort"
        sizeHeader="col-size"
        weekHeaders={['W1', 'W2', 'W3', 'W4']}
        rows={[{ cohort: '11/09 – 11/15', size: 41, weeks: [0.46, 0.31, 0.24, 0.19] }]}
        formatRatio={(r) => `${Math.round(r * 100)}%`}
        formatSize={String}
        emptyText="Not enough data"
      />,
    )
    const wrap = container.querySelector('.sc-scroll-wrap') as HTMLElement
    const scroller = container.querySelector('.sc-scroll') as HTMLElement
    expect(wrap.hasAttribute('data-more')).toBe(true)
    scroller.scrollLeft = 100
    fireEvent.scroll(scroller)
    expect(wrap.hasAttribute('data-more')).toBe(false)
  })

  it('待处理：数量大于 0 标出，读取失败显示占位，可自定义链接', () => {
    render(
      <PendingStrip
        label="pending-strip"
        unknownText="—"
        items={[
          { id: 'refunds', label: 'pending-refunds', count: 2, href: '/admin/refunds' },
          { id: 'reports', label: 'pending-reports', count: 0, href: '/admin/reports' },
          { id: 'confirm', label: 'pending-confirm', count: null, href: '/admin/confirm' },
        ]}
        renderLink={({ item, className, children }) => (
          <a href={`${item.href}?from=overview`} className={className}>
            {children}
          </a>
        )}
      />,
    )
    const list = screen.getByRole('list', { name: 'pending-strip' })
    const links = within(list).getAllByRole('link')
    expect(links.map((link) => link.getAttribute('href'))).toEqual([
      '/admin/refunds?from=overview',
      '/admin/reports?from=overview',
      '/admin/confirm?from=overview',
    ])
    expect(within(links[0] as HTMLElement).getByText('2').className).toContain(
      'sc-pending-count-active',
    )
    expect(within(links[1] as HTMLElement).getByText('0').className).toBe('sc-pending-count')
    expect(within(links[2] as HTMLElement).getByText('—')).toBeTruthy()
  })

  it('窄栏直达末项、选长名第三站和返回首站，选中按钮两端都在栏内', () => {
    const options = ['alpha', 'beta', 'gamma-long-name', 'all'].map((value) => ({
      value,
      label: value,
    }))
    const tabs = (value: string) => (
      <RangeTabs label="sites" value={value} options={options} onChange={() => {}} />
    )
    // 390px 手机，栏从 16 到 374。前两项总宽 187，长名第三站 263，末项 77。
    const edges = [0, 81, 187, 450, 527]
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      const group = this.parentElement
      if (!group || this.tagName !== 'BUTTON') return new DOMRect(16, 0, 358, 44)
      const index = Array.from(group.children).indexOf(this)
      const start = edges[index] ?? 0
      return new DOMRect(16 + start - group.scrollLeft, 4, (edges[index + 1] ?? 0) - start, 36)
    })
    const { rerender } = render(tabs('all'))
    const group = screen.getByRole('group')
    const check = () => {
      const selected = within(group).getByRole('button', { pressed: true })
      const bounds = group.getBoundingClientRect()
      const item = selected.getBoundingClientRect()
      expect(item.left).toBeGreaterThanOrEqual(bounds.left)
      expect(item.right).toBeLessThanOrEqual(bounds.right)
      expect(document.activeElement).not.toBe(selected)
    }
    check()
    rerender(tabs('gamma-long-name'))
    check()
    rerender(tabs('alpha'))
    check()
  })

  it('时间范围：当前项 aria-pressed，点其他项回调', () => {
    const changes: string[] = []
    render(
      <RangeTabs
        label="range-group"
        value="30"
        options={[
          { value: '7', label: 'range-7' },
          { value: '30', label: 'range-30' },
          { value: '90', label: 'range-90' },
        ]}
        onChange={(value) => changes.push(value)}
      />,
    )
    const group = screen.getByRole('group', { name: 'range-group' })
    expect(within(group).getByRole('button', { name: 'range-30', pressed: true })).toBeTruthy()
    fireEvent.click(within(group).getByRole('button', { name: 'range-30' }))
    fireEvent.click(within(group).getByRole('button', { name: 'range-90' }))
    expect(changes).toEqual(['90'])
  })
})

// 类型检查（pnpm typecheck 覆盖 test/）：组件不带默认文案，缺文字属性时报错
function MissingCopy() {
  return (
    <>
      {/* @ts-expect-error 缺 emptyText 与 alt */}
      <StackedBarChart title="x" series={[]} points={[]} formatValue={String} />
      {/* @ts-expect-error 缺 deltaLabel 与 noDelta */}
      <KpiCard label="x" value="1" delta={null} />
      {/* @ts-expect-error 缺 unknownText */}
      <PendingStrip label="x" items={[]} />
      {/* @ts-expect-error 缺 label */}
      <RangeTabs options={[]} value="7" onChange={() => {}} />
      {/* @ts-expect-error 缺 emptyText */}
      <FunnelCard title="x" steps={[]} formatValue={String} />
    </>
  )
}

it('缺文案属性的写法只用于类型检查（见上方 @ts-expect-error）', () => {
  expect(MissingCopy).toBeTypeOf('function')
})

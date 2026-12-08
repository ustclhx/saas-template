import {
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  useId,
  useRef,
  useState,
} from 'react'
import { niceMax } from './scale.ts'

// 堆叠柱状图与双线图（design 决策 7）：同一套坐标框、图例、悬停 / 键盘提示与空状态。
// SVG 按固定视框绘制、横向随容器拉伸（preserveAspectRatio="none"），描边用 non-scaling-stroke 保持粗细。
// 文字全部由调用方传入，组件不带任何默认文案。

export type HeadingLevel = 2 | 3 | 4

export interface ChartSeries {
  /** 图例与提示里的系列名 */
  readonly label: string
}

export interface ChartPoint {
  /** 横轴刻度文字，如「11/08」 */
  readonly tick: string
  /** 提示框标题，如「11 月 29 日 周日」或一周的起止 */
  readonly title: string
  /** 与 series 一一对应的数值；负数按 0 画，提示里照常显示原值 */
  readonly values: readonly number[]
}

export interface ChartProps {
  readonly title: string
  /** 图表的替代文字：说明画的是什么及合计等要点，读屏和键盘聚焦时读出 */
  readonly alt: string
  /** 没有数据（无点或全为 0）时在坐标框中间显示 */
  readonly emptyText: string
  readonly series: readonly ChartSeries[]
  readonly points: readonly ChartPoint[]
  /** 纵轴刻度与默认提示中的数值格式 */
  readonly formatValue: (value: number) => string
  /** 自定义提示内容（标题之下）；默认每个系列一行「系列名 数值」，只有一个系列时只显示数值 */
  readonly tooltip?: (point: ChartPoint) => ReactNode
  /** 图例右侧的附加内容，如「成功率 95.3%」 */
  readonly legendExtra?: ReactNode
  readonly headingLevel?: HeadingLevel
  readonly className?: string
}

/** SVG 视框尺寸：与设计稿一致，实际宽度随容器拉伸 */
const VIEW_W = 528
const VIEW_H = 180
/** 横轴最多显示的刻度数 */
const MAX_TICKS = 5
/** 堆叠时上一段顶端与下一段之间留出的缝隙（视框单位） */
const STACK_GAP = 2

/** 系列序号 → 颜色（1 蓝、2 橙）与是否加斜纹（第 3 个起） */
export function seriesTone(index: number): { readonly color: 1 | 2; readonly hatch: boolean } {
  return { color: index % 2 === 0 ? 1 : 2, hatch: index >= 2 }
}

function classes(...names: readonly (string | false | undefined)[]): string {
  return names.filter(Boolean).join(' ')
}

/** 横轴显示哪些点的刻度：不超过 5 个，首尾必含、其余均匀分布 */
export function tickIndexes(count: number): number[] {
  if (count <= MAX_TICKS) return Array.from({ length: count }, (_, i) => i)
  const last = count - 1
  return [...new Set([0, 1, 2, 3, 4].map((part) => Math.round((last * part) / 4)))]
}

function isEmpty(points: readonly ChartPoint[]): boolean {
  return points.every((point) => point.values.every((value) => !(value > 0)))
}

function Heading(props: { level: HeadingLevel; children: ReactNode }) {
  const Tag = `h${props.level}` as const
  return <Tag className="sc-title">{props.children}</Tag>
}

/** 带标题的图表卡片外框；漏斗、留存与总控台对比表共用。不设无障碍名称：一页多张卡片时不成为重名地标，由标题组织结构 */
export function ChartCard(props: {
  readonly title: string
  readonly headingLevel?: HeadingLevel | undefined
  readonly legend?: ReactNode
  readonly className?: string | undefined
  readonly children: ReactNode
}) {
  return (
    <section className={classes('sc-card', props.className)}>
      <div className="sc-card-head">
        <Heading level={props.headingLevel ?? 2}>{props.title}</Heading>
        {props.legend}
      </div>
      {props.children}
    </section>
  )
}

function Legend(props: {
  series: readonly ChartSeries[]
  kind: 'bar' | 'line'
  extra?: ReactNode
}) {
  if (props.series.length < 2 && !props.extra) return null
  return (
    <ul className="sc-legend">
      {props.series.length >= 2
        ? props.series.map((series, index) => {
            const tone = seriesTone(index)
            return (
              <li key={series.label} className="sc-legend-item">
                <span
                  aria-hidden="true"
                  className={classes(
                    'sc-swatch',
                    props.kind === 'line' && 'sc-swatch-line',
                    `sc-fill-${tone.color}`,
                    tone.hatch && 'sc-hatch',
                  )}
                />
                {series.label}
              </li>
            )
          })
        : null}
      {props.extra ? <li className="sc-legend-item">{props.extra}</li> : null}
    </ul>
  )
}

/** 第 3 个系列起的斜纹填充 */
function HatchPatterns(props: { prefix: string; count: number }) {
  const hatched = Array.from({ length: Math.max(0, props.count - 2) }, (_, i) => i + 2)
  if (hatched.length === 0) return null
  return (
    <defs>
      {hatched.map((index) => (
        <pattern
          key={index}
          id={`${props.prefix}-hatch-${index}`}
          width="4"
          height="4"
          patternUnits="userSpaceOnUse"
          patternTransform="rotate(45)"
        >
          <rect width="4" height="4" className={`sc-hatch-ground-${seriesTone(index).color}`} />
          <line x1="0" y1="0" x2="0" y2="4" className="sc-hatch-line" />
        </pattern>
      ))}
    </defs>
  )
}

/** 一根柱子（或堆叠中的一段）的路径；round 时顶端两角圆 3 个单位 */
function barPath(x: number, width: number, bottom: number, top: number, round: boolean): string {
  const height = bottom - top
  if (height < 0.5) return ''
  const r = round ? Math.min(3, height, width / 2) : 0
  const f = (n: number) => n.toFixed(1)
  return `M${f(x)} ${f(bottom)}V${f(top + r)}Q${f(x)} ${f(top)} ${f(x + r)} ${f(top)}H${f(x + width - r)}Q${f(x + width)} ${f(top)} ${f(x + width)} ${f(top + r)}V${f(bottom)}Z`
}

/** 堆叠柱的各系列路径（每个系列一条 path） */
export function stackedBarPaths(
  points: readonly ChartPoint[],
  seriesCount: number,
  max: number,
): string[] {
  const n = Math.max(1, points.length)
  const slot = VIEW_W / n
  const width = Math.min(slot * 0.57, 28)
  const paths = Array.from({ length: seriesCount }, () => '')
  points.forEach((point, i) => {
    const x = i * slot + (slot - width) / 2
    const values = Array.from({ length: seriesCount }, (_, s) => Math.max(0, point.values[s] ?? 0))
    const topmost = values.findLastIndex((value) => value > 0)
    let total = 0
    let previousTop: number | null = null
    values.forEach((value, s) => {
      if (value <= 0) return
      total += value
      const top = VIEW_H - (total / max) * VIEW_H
      const bottom = previousTop === null ? VIEW_H : Math.max(previousTop - STACK_GAP, top)
      paths[s] += barPath(x, width, bottom, top, s === topmost)
      previousTop = top
    })
  })
  return paths
}

function lineY(value: number, max: number): number {
  return VIEW_H - (Math.max(0, value) / max) * (VIEW_H - 4) - 2
}

/** 折线路径：点落在各自时间段的中央 */
export function linePath(points: readonly ChartPoint[], seriesIndex: number, max: number): string {
  const slot = VIEW_W / Math.max(1, points.length)
  return points
    .map(
      (point, i) =>
        `${i ? 'L' : 'M'}${(i * slot + slot / 2).toFixed(1)} ${lineY(point.values[seriesIndex] ?? 0, max).toFixed(1)}`,
    )
    .join('')
}

function DefaultTooltip(props: {
  point: ChartPoint
  series: readonly ChartSeries[]
  formatValue: (value: number) => string
}) {
  if (props.series.length <= 1) {
    return <div className="sc-tooltip-value">{props.formatValue(props.point.values[0] ?? 0)}</div>
  }
  return (
    <>
      {props.series.map((series, index) => {
        const tone = seriesTone(index)
        return (
          <div key={series.label} className="sc-tooltip-row">
            <span
              aria-hidden="true"
              className={classes('sc-swatch', `sc-fill-${tone.color}`, tone.hatch && 'sc-hatch')}
            />
            <span>{series.label}</span>
            <span className="sc-strong">{props.formatValue(props.point.values[index] ?? 0)}</span>
          </div>
        )
      })}
    </>
  )
}

function Chart(props: ChartProps & { readonly kind: 'bar' | 'line' }) {
  const { points, series, formatValue } = props
  const empty = points.length === 0 || isEmpty(points)
  const [active, setActive] = useState<number | null>(null)
  const plotRef = useRef<HTMLDivElement>(null)
  const prefix = `sc${useId().replace(/[^\w-]/g, '')}`
  const highest = Math.max(
    0,
    ...points.map((point) =>
      props.kind === 'bar'
        ? point.values.reduce((sum, value) => sum + Math.max(0, value), 0)
        : Math.max(0, ...point.values),
    ),
  )
  const max = niceMax(highest)
  const shown = active !== null && active < points.length && !empty ? active : null
  const n = Math.max(1, points.length)
  const centerOf = (index: number) => ((index + 0.5) / n) * 100

  function indexAt(event: PointerEvent<HTMLDivElement>): number | null {
    const box = plotRef.current?.getBoundingClientRect()
    if (!box || box.width <= 0 || points.length === 0) return null
    const ratio = (event.clientX - box.left) / box.width
    return Math.min(points.length - 1, Math.max(0, Math.floor(ratio * points.length)))
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (points.length === 0) return
    const last = points.length - 1
    const current = active ?? last
    const next =
      event.key === 'ArrowLeft'
        ? Math.max(0, current - 1)
        : event.key === 'ArrowRight'
          ? Math.min(last, current + 1)
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? last
              : event.key === 'Escape'
                ? null
                : undefined
    if (next === undefined) return
    event.preventDefault()
    setActive(next)
  }

  const paths = props.kind === 'bar' ? stackedBarPaths(points, series.length, max) : []
  const point = shown === null ? null : points[shown]
  const x = shown === null ? 0 : centerOf(shown)
  // 提示框放在参考线右侧；靠右时翻到左侧，避免超出卡片
  const flip = x > 60
  const ticks = tickIndexes(points.length)

  return (
    <ChartCard
      title={props.title}
      headingLevel={props.headingLevel}
      className={props.className}
      legend={<Legend series={series} kind={props.kind} extra={props.legendExtra} />}
    >
      <div className="sc-chart">
        <div aria-hidden="true" className="sc-yaxis">
          <span>{formatValue(max)}</span>
          <span>{formatValue(max / 2)}</span>
          <span>{formatValue(0)}</span>
        </div>
        <div className="sc-plot-col">
          {/* biome-ignore lint/a11y/useSemanticElements: 可聚焦的图表区域，方向键逐点查看，没有对应的原生元素 */}
          <div
            ref={plotRef}
            role="group"
            aria-label={props.alt}
            tabIndex={empty ? undefined : 0}
            className="sc-plot"
            data-slot="chart-plot"
            onKeyDown={onKeyDown}
            onFocus={() => setActive((current) => current ?? points.length - 1)}
            onBlur={() => setActive(null)}
            onPointerMove={(event) => {
              if (!empty) setActive(indexAt(event))
            }}
            onPointerLeave={() => {
              if (document.activeElement !== plotRef.current) setActive(null)
            }}
          >
            <svg
              aria-hidden="true"
              className="sc-svg"
              viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
              preserveAspectRatio="none"
            >
              <HatchPatterns prefix={prefix} count={series.length} />
              <path
                className="sc-grid"
                vectorEffect="non-scaling-stroke"
                d={`M0 0.5H${VIEW_W}M0 ${VIEW_H / 2}H${VIEW_W}M0 ${VIEW_H - 0.5}H${VIEW_W}`}
              />
              {empty
                ? null
                : props.kind === 'bar'
                  ? paths.map((d, index) => {
                      const tone = seriesTone(index)
                      return (
                        <path
                          // biome-ignore lint/suspicious/noArrayIndexKey: 系列顺序固定
                          key={index}
                          d={d}
                          className={tone.hatch ? undefined : `sc-bar-${tone.color}`}
                          fill={tone.hatch ? `url(#${prefix}-hatch-${index})` : undefined}
                        />
                      )
                    })
                  : // 第一个系列画在最上层（设计稿：「用掉」压在「发出」之上）
                    series
                      .map((_, index) => index)
                      .reverse()
                      .map((index) => (
                        <path
                          key={index}
                          d={linePath(points, index, max)}
                          className={`sc-line sc-line-${seriesTone(index).color}`}
                          strokeDasharray={seriesTone(index).hatch ? '4 3' : undefined}
                          vectorEffect="non-scaling-stroke"
                        />
                      ))}
            </svg>
            {point ? (
              <>
                <div aria-hidden="true" className="sc-guide" style={{ left: `${x}%` }} />
                {props.kind === 'line'
                  ? series.map((_, index) => (
                      <div
                        // biome-ignore lint/suspicious/noArrayIndexKey: 系列顺序固定
                        key={index}
                        aria-hidden="true"
                        className={`sc-dot sc-fill-${seriesTone(index).color}`}
                        style={{
                          left: `${x}%`,
                          top: `${(lineY(point.values[index] ?? 0, max) / VIEW_H) * 100}%`,
                        }}
                      />
                    ))
                  : null}
              </>
            ) : null}
            {/* 提示框同时是读屏的播报区：键盘移动时读出日期与数值 */}
            <div
              role="status"
              className={point ? 'sc-tooltip' : 'sc-sr-only'}
              style={
                point
                  ? flip
                    ? { right: `calc(${100 - x}% + 8px)` }
                    : { left: `calc(${x}% + 8px)` }
                  : undefined
              }
            >
              {point ? (
                <>
                  <div className="sc-muted">{point.title}</div>
                  {props.tooltip ? (
                    props.tooltip(point)
                  ) : (
                    <DefaultTooltip point={point} series={series} formatValue={formatValue} />
                  )}
                </>
              ) : null}
            </div>
            {empty ? (
              <div className="sc-empty">
                <span className="sc-empty-text">{props.emptyText}</span>
              </div>
            ) : null}
          </div>
          <div aria-hidden="true" className="sc-xaxis">
            {ticks.map((index) => (
              <span key={index} className="sc-tick" style={{ left: `${centerOf(index)}%` }}>
                {points[index]?.tick}
              </span>
            ))}
          </div>
        </div>
      </div>
    </ChartCard>
  )
}

/** 按天（或按周）的堆叠柱状图：新注册、收入（一次性 + 订阅）、生成（成功 + 失败） */
export function StackedBarChart(props: ChartProps) {
  return <Chart {...props} kind="bar" />
}

/** 两条折线：积分用掉与发出 */
export function DualLineChart(props: ChartProps) {
  return <Chart {...props} kind="line" />
}

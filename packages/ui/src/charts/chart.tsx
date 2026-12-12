import {
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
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
  /**
   * 这一点不完整（如按周合并时不满 7 天的周）时的说明，由调用方传入，如「不满一周（含 3 天）」。
   * 有值时柱子画浅一档（带系列色描边）、折线连到这一点的一段画虚线，提示框标题下显示这句
   */
  readonly partialNote?: string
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
  /**
   * 纵轴刻度的写法，默认同 formatValue。数值可能很大时传紧凑写法（如「30亿」「3B」）：
   * 纵轴文字变宽会挤窄坐标区，窄屏上 7 个日期会重叠
   */
  readonly formatAxis?: (value: number) => string
  /** 自定义提示内容（标题之下）；默认每个系列一行「系列名 数值」，只有一个系列时只显示数值 */
  readonly tooltip?: (point: ChartPoint) => ReactNode
  /** 图例右侧的附加内容，如「成功率 95.3%」 */
  readonly legendExtra?: ReactNode
  /**
   * 是否按空图显示；默认所有值为 0 时为空。柱高画净额、但当天有别的数（如只有退款）时传 false，
   * 仍可悬停、聚焦看提示
   */
  readonly empty?: boolean
  readonly headingLevel?: HeadingLevel
  readonly className?: string
}

/** SVG 视框尺寸：与设计稿一致，实际宽度随容器拉伸 */
const VIEW_W = 528
const VIEW_H = 180
/** 横轴最多显示的刻度数 */
const MAX_TICKS = 5
/** 堆叠时上一段顶端与下一段之间留出的缝隙（视框单位）；段太矮时缩到段高的一半 */
const STACK_GAP = 2
/** 非零柱段的最小高度（视框单位，约 2px）：比例悬殊时小值也看得见，如 100 次成功里的 1 次失败 */
const MIN_SEGMENT = 2

/** 系列序号 → 颜色（1 蓝、2 橙、3 青绿、4 梅紫）与是否加斜纹（第 5 个起） */
export function seriesTone(index: number): {
  readonly color: 1 | 2 | 3 | 4
  readonly hatch: boolean
} {
  return { color: ((index % 4) + 1) as 1 | 2 | 3 | 4, hatch: index >= 4 }
}

function classes(...names: readonly (string | false | undefined)[]): string {
  return names.filter(Boolean).join(' ')
}

/** 每个点都标刻度的最多点数：7 天按天时每根柱下都标日期，间隔均匀 */
const ALL_TICKS_UP_TO = 7

/** 横轴显示哪些点的刻度：7 个以内全标；更多时不超过 5 个，首尾必含、其余均匀分布 */
export function tickIndexes(count: number): number[] {
  if (count <= Math.max(MAX_TICKS, ALL_TICKS_UP_TO))
    return Array.from({ length: count }, (_, i) => i)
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

/** 第 5 个系列起的斜纹填充 */
function HatchPatterns(props: { prefix: string; count: number }) {
  const hatched = Array.from({ length: Math.max(0, props.count - 4) }, (_, i) => i + 4)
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
  if (height <= 0) return ''
  const r = round ? Math.min(3, height, width / 2) : 0
  const f = (n: number) => n.toFixed(1)
  return `M${f(x)} ${f(bottom)}V${f(top + r)}Q${f(x)} ${f(top)} ${f(x + r)} ${f(top)}H${f(x + width - r)}Q${f(x + width)} ${f(top)} ${f(x + width)} ${f(top + r)}V${f(bottom)}Z`
}

/**
 * 堆叠柱的各系列路径（每个系列一条 path）。partial 为 false 时只画完整的点，为 true 时只画带 partialNote 的点
 * （浅一档另画一层），两层位置与高度按同一套规则算
 */
export function stackedBarPaths(
  points: readonly ChartPoint[],
  seriesCount: number,
  max: number,
  partial = false,
): string[] {
  const n = Math.max(1, points.length)
  const slot = VIEW_W / n
  const width = Math.min(slot * 0.57, 28)
  const paths = Array.from({ length: seriesCount }, () => '')
  points.forEach((point, i) => {
    if (Boolean(point.partialNote) !== partial) return
    const x = i * slot + (slot - width) / 2
    const values = Array.from({ length: seriesCount }, (_, s) => Math.max(0, point.values[s] ?? 0))
    const topmost = values.findLastIndex((value) => value > 0)
    let base = VIEW_H
    let first = true
    values.forEach((value, s) => {
      if (value <= 0) return
      const height = Math.max((value / max) * VIEW_H, MIN_SEGMENT)
      const top = Math.max(0, base - height)
      // 缝隙从本段底部让出，最多占本段高度的一半，非零段至少留下 1 个单位
      const gap = first ? 0 : Math.min(STACK_GAP, (base - top) / 2)
      paths[s] += barPath(x, width, base - gap, top, s === topmost)
      base = top
      first = false
    })
  })
  return paths
}

function lineY(value: number, max: number): number {
  return VIEW_H - (Math.max(0, value) / max) * (VIEW_H - 4) - 2
}

/**
 * 折线路径：点落在各自时间段的中央。两端都完整的线段进 solid，一端带 partialNote 的线段进 dashed（画虚线）
 */
export function linePaths(
  points: readonly ChartPoint[],
  seriesIndex: number,
  max: number,
): { readonly solid: string; readonly dashed: string } {
  const slot = VIEW_W / Math.max(1, points.length)
  const at = (i: number) =>
    `${(i * slot + slot / 2).toFixed(1)} ${lineY(points[i]?.values[seriesIndex] ?? 0, max).toFixed(1)}`
  let solid = ''
  let dashed = ''
  for (let i = 1; i < points.length; i++) {
    if (points[i - 1]?.partialNote || points[i]?.partialNote) dashed += `M${at(i - 1)}L${at(i)}`
    // 与上一段相连时接着画，拐角保持圆角连接
    else solid += solid.endsWith(at(i - 1)) ? `L${at(i)}` : `M${at(i - 1)}L${at(i)}`
  }
  return { solid, dashed }
}

/** 提示框到坐标区左边的距离（px）：参考线右侧 8px；超出时翻到左侧；仍放不下时贴住坐标区一端 */
export function tooltipLeft(guide: number, width: number, plotWidth: number): number {
  const gap = 8
  if (guide + gap + width <= plotWidth) return guide + gap
  if (guide - gap - width >= 0) return guide - gap - width
  return Math.max(0, plotWidth - width)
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
  const formatAxis = props.formatAxis ?? formatValue
  const empty = points.length === 0 || (props.empty ?? isEmpty(points))
  const [active, setActive] = useState<number | null>(null)
  const plotRef = useRef<HTMLDivElement>(null)
  /** 触屏按下时的点，抬手才提交为选中点 */
  const touchIndex = useRef<number | null>(null)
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
  const partialPaths = props.kind === 'bar' ? stackedBarPaths(points, series.length, max, true) : []
  const point = shown === null ? null : points[shown]
  const x = shown === null ? 0 : centerOf(shown)
  const tooltipRef = useRef<HTMLDivElement>(null)
  // 提示框按实际宽度定位：先放参考线右侧，放不下翻到左侧，两边都放不下时贴着坐标区一端；
  // 最宽为坐标区宽度（charts.css），再长的文字换行，不撑出卡片与页面
  function placeTooltip() {
    const tooltip = tooltipRef.current
    const plot = plotRef.current
    if (!tooltip || !plot || shown === null) return
    tooltip.style.left = `${tooltipLeft((x / 100) * plot.clientWidth, tooltip.offsetWidth, plot.clientWidth)}px`
  }
  // 不带依赖：选中的点或提示内容变化后都要重新量（换点时按 charts.css 的位置过渡滑过去）
  useLayoutEffect(placeTooltip)
  const placeRef = useRef(placeTooltip)
  placeRef.current = placeTooltip
  const open = shown !== null
  // 提示开着时窗口缩放、坐标区变宽变窄：按新宽度直接跳到新位置（data-instant 关掉位置过渡，两帧后恢复），
  // 不沿用旧的像素位置撑宽页面。观察器只随提示打开 / 关闭建拆，只在坐标区宽度确实变化时生效，换点的过渡不受影响
  useEffect(() => {
    const tooltip = tooltipRef.current
    const plot = plotRef.current
    if (!open || !tooltip || !plot || typeof ResizeObserver === 'undefined') return
    let width = plot.clientWidth
    let frame = 0
    const observer = new ResizeObserver(() => {
      if (plot.clientWidth === width) return
      width = plot.clientWidth
      tooltip.dataset.instant = ''
      placeRef.current()
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => {
          delete tooltip.dataset.instant
        })
      })
    })
    observer.observe(plot)
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
      delete tooltip.dataset.instant
    }
  }, [open])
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
          <span>{formatAxis(max)}</span>
          <span>{formatAxis(max / 2)}</span>
          <span>{formatAxis(0)}</span>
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
            // 键盘聚焦默认选最后一点；鼠标按下、触屏点按完成时按坐标选点，随后的聚焦保留
            onFocus={() => setActive((current) => current ?? points.length - 1)}
            onPointerDown={(event) => {
              if (empty) return
              // 触屏按下可能是在滑动页面：先记下，抬手（点按完成）才选点，浏览器接管滚动时丢弃
              if (event.pointerType === 'touch') touchIndex.current = indexAt(event)
              else setActive(indexAt(event))
            }}
            onPointerUp={(event) => {
              if (event.pointerType !== 'touch' || touchIndex.current === null) return
              setActive(touchIndex.current)
              touchIndex.current = null
            }}
            onPointerCancel={() => {
              touchIndex.current = null
            }}
            onBlur={() => setActive(null)}
            onPointerMove={(event) => {
              // 触屏移动是滑动页面，不跟着换点
              if (!empty && event.pointerType !== 'touch') setActive(indexAt(event))
            }}
            onPointerLeave={(event) => {
              // 触屏抬手后也会触发离开（早于点按带来的聚焦）：触屏的提示保留到失焦
              if (event.pointerType !== 'touch' && document.activeElement !== plotRef.current) {
                setActive(null)
              }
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
                  ? [
                      ...paths.map((d, index) => {
                        const tone = seriesTone(index)
                        return (
                          <path
                            // biome-ignore lint/suspicious/noArrayIndexKey: 系列顺序固定
                            key={`full-${index}`}
                            d={d}
                            className={tone.hatch ? undefined : `sc-bar-${tone.color}`}
                            fill={tone.hatch ? `url(#${prefix}-hatch-${index})` : undefined}
                          />
                        )
                      }),
                      // 不完整的点：浅一档填充，描边仍用系列色（对卡片 ≥ 3:1，柱子轮廓看得清）
                      ...partialPaths.map((d, index) => {
                        const tone = seriesTone(index)
                        return d ? (
                          <path
                            // biome-ignore lint/suspicious/noArrayIndexKey: 系列顺序固定
                            key={`partial-${index}`}
                            d={d}
                            data-partial=""
                            className={classes(
                              'sc-bar-partial',
                              `sc-bar-partial-${tone.color}`,
                              tone.hatch && 'sc-bar-partial-hatch',
                            )}
                            fill={tone.hatch ? `url(#${prefix}-hatch-${index})` : undefined}
                            vectorEffect="non-scaling-stroke"
                          />
                        ) : null
                      }),
                    ]
                  : // 第一个系列画在最上层（设计稿：「用掉」压在「发出」之上）
                    series
                      .map((_, index) => index)
                      .reverse()
                      .map((index) => {
                        const line = linePaths(points, index, max)
                        const tone = seriesTone(index)
                        return (
                          <g key={index}>
                            <path
                              d={line.solid}
                              className={`sc-line sc-line-${tone.color}`}
                              strokeDasharray={tone.hatch ? '4 3' : undefined}
                              vectorEffect="non-scaling-stroke"
                            />
                            {line.dashed ? (
                              <path
                                d={line.dashed}
                                data-partial=""
                                className={`sc-line sc-line-partial sc-line-${tone.color}`}
                                vectorEffect="non-scaling-stroke"
                              />
                            ) : null}
                          </g>
                        )
                      })}
            </svg>
            {/* 双线图只有一个点时连不成线：直接画出各系列的点 */}
            {props.kind === 'line' && points.length === 1 && !empty && !point
              ? series.map((_, index) => (
                  <div
                    // biome-ignore lint/suspicious/noArrayIndexKey: 系列顺序固定
                    key={index}
                    aria-hidden="true"
                    data-slot="chart-single-dot"
                    className={`sc-dot sc-fill-${seriesTone(index).color}`}
                    style={{
                      left: `${centerOf(0)}%`,
                      top: `${(lineY(points[0]?.values[index] ?? 0, max) / VIEW_H) * 100}%`,
                    }}
                  />
                ))
              : null}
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
            <div ref={tooltipRef} role="status" className={point ? 'sc-tooltip' : 'sc-sr-only'}>
              {point ? (
                <>
                  <div className="sc-muted">{point.title}</div>
                  {point.partialNote ? (
                    <div className="sc-tooltip-note" data-slot="chart-partial-note">
                      {point.partialNote}
                    </div>
                  ) : null}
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

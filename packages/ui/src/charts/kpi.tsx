import { type ReactNode, useLayoutEffect, useRef } from 'react'
import type { Delta } from './scale.ts'

// 数字卡片与走势线（design 决策 7）：标签、数值、「较上期」变化与小走势线。文字由调用方传入。
// 一排卡片放进 KpiGrid：变化文字与走势线（最短 SPARK_MIN）在每张卡片都放得下时同行，否则整组换行，同一排高低一致。

/** 走势线视框：宽 100、高 24，上下各留 2 */
const SPARK_W = 100
const SPARK_H = 24
/** 与走势线同行时走势线的最短宽度与间距（与 charts.css 的 .sc-spark、.sc-kpi-foot 一致） */
const SPARK_MIN = 48
const FOOT_GAP = 12

/** 走势线路径；没有数据或全为 0 时是一条贴底的平线（设计稿 SiteEmpty） */
export function sparkPath(values: readonly number[]): string {
  const points = values.length > 1 ? values : [values[0] ?? 0, values[0] ?? 0]
  const max = Math.max(1, ...points)
  const last = points.length - 1
  return points
    .map(
      (value, i) =>
        `${i ? 'L' : 'M'}${((i * SPARK_W) / last).toFixed(1)} ${(SPARK_H - 2 - (Math.max(0, value) / max) * (SPARK_H - 4)).toFixed(1)}`,
    )
    .join('')
}

/** 小走势线：纯装饰（aria-hidden），趋势由卡片数值与变化文字表达 */
export function Sparkline(props: {
  readonly values: readonly number[]
  readonly className?: string
}) {
  return (
    <svg
      aria-hidden="true"
      viewBox={`0 0 ${SPARK_W} ${SPARK_H}`}
      preserveAspectRatio="none"
      className={props.className ? `sc-spark ${props.className}` : 'sc-spark'}
    >
      <path
        className="sc-spark-line"
        d={sparkPath(props.values)}
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  )
}

export interface KpiCardProps {
  readonly label: string
  /** 标签旁的附加内容，如算法说明的悬停提示按钮 */
  readonly labelAddon?: ReactNode
  /** 已格式化的数值，如「$1,179」「4.9%」；没有数据时由调用方传「—」 */
  readonly value: ReactNode
  /** 「较上期」字样 */
  readonly deltaLabel: string
  /** 变化（formatDelta 的结果）；null 表示无可比数据 */
  readonly delta: Delta | null
  /** delta 为 null 时显示的文字，如「—」 */
  readonly noDelta: string
  /** 变化数字后的单位，如百分点的「个点」 */
  readonly deltaUnit?: string
  /** 哪个方向算好：多数指标上升为好，退款等为下降为好 */
  readonly goodWhen?: 'up' | 'down'
  readonly spark?: readonly number[]
  readonly className?: string
}

export function KpiCard(props: KpiCardProps) {
  const { delta } = props
  const good = props.goodWhen ?? 'up'
  const tone =
    delta === null || delta.direction === 'flat'
      ? null
      : delta.direction === good
        ? 'sc-delta-good'
        : 'sc-delta-bad'
  return (
    <div className={props.className ? `sc-kpi ${props.className}` : 'sc-kpi'} data-slot="kpi-card">
      <div className="sc-kpi-label">
        <span>{props.label}</span>
        {props.labelAddon}
      </div>
      <div className="sc-kpi-value">{props.value}</div>
      <div className="sc-kpi-foot">
        <div className="sc-kpi-delta">
          {props.deltaLabel} {/* 涨跌数字与单位整体换行，不在中间断开 */}
          <span className={tone ? `sc-delta ${tone}` : 'sc-delta'}>
            {delta === null
              ? props.noDelta
              : props.deltaUnit
                ? `${delta.text} ${props.deltaUnit}`
                : delta.text}
          </span>
        </div>
        {props.spark ? <Sparkline values={props.spark} /> : null}
      </div>
    </div>
  )
}

export interface KpiGridProps {
  readonly children: ReactNode
  /** 列数等布局由调用方给，如 Tailwind 的 grid 类名 */
  readonly className?: string
}

/** 每张卡片变化文字不换行时的宽度 + 间距 + 最短走势线都不超出底栏宽度，整组才同行 */
function footsFit(grid: HTMLElement): boolean {
  grid.dataset.kpiMeasure = ''
  const fit = [...grid.querySelectorAll<HTMLElement>('.sc-kpi-foot')].every((foot) => {
    const delta = foot.querySelector<HTMLElement>('.sc-kpi-delta')
    if (!delta || !foot.querySelector('.sc-spark')) return true
    return delta.scrollWidth + FOOT_GAP + SPARK_MIN <= foot.clientWidth
  })
  delete grid.dataset.kpiMeasure
  return fit
}

/** 一排数字卡片：同排的走势线统一同行或统一换到下一行（data-kpi-stack） */
export function KpiGrid(props: KpiGridProps) {
  const ref = useRef<HTMLDivElement>(null)
  // 每次渲染（数值、语言变化）与尺寸变化后重新判断；读写在同一帧内完成，不闪动
  useLayoutEffect(() => {
    const grid = ref.current
    if (!grid) return
    const update = () => {
      grid.toggleAttribute('data-kpi-stack', !footsFit(grid))
    }
    update()
    if (typeof ResizeObserver === 'undefined') return
    // 切换换行会改变高度：放到下一帧，避免在观察回调里再触发尺寸变化
    let frame = 0
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(update)
    })
    observer.observe(grid)
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
    }
  })
  return (
    <div
      ref={ref}
      className={props.className ? `sc-kpi-grid ${props.className}` : 'sc-kpi-grid'}
      data-slot="kpi-grid"
    >
      {props.children}
    </div>
  )
}

import { useEffect, useId, useRef, useState } from 'react'
import { ChartCard, type HeadingLevel } from './chart.tsx'

// 按周留存表：每行一个注册周，格子按比例取 6 档蓝阶（--chart-ramp-1..6），未过完的周留空。

export interface RetentionRow {
  /** 注册那周的显示文字，如「11/09 – 11/15」 */
  readonly cohort: string
  readonly size: number
  /** 第 1–N 周回来的比例（0–1）；null 表示那周还没过完 */
  readonly weeks: readonly (number | null)[]
}

export interface RetentionTableProps {
  readonly title: string
  readonly cohortHeader: string
  readonly sizeHeader: string
  /** 每周的列名，如「第 1 周」 */
  readonly weekHeaders: readonly string[]
  readonly rows: readonly RetentionRow[]
  /** 比例的显示，如 0.46 → 「46%」 */
  readonly formatRatio: (ratio: number) => string
  readonly formatSize: (size: number) => string
  /** 没有任何注册周时显示 */
  readonly emptyText: string
  readonly headingLevel?: HeadingLevel
  readonly className?: string
}

/** 比例 → 蓝阶档位 1–6：每 9 个百分点一档，45% 及以上为最深一档（设计稿 Main） */
export function retentionStep(ratio: number): 1 | 2 | 3 | 4 | 5 | 6 {
  const percent = Math.round(Math.max(0, ratio) * 100)
  return Math.min(6, Math.floor(percent / 9) + 1) as 1 | 2 | 3 | 4 | 5 | 6
}

/** 滚动区右侧还有没露出的内容时为 true（只在可横向滚动时出现），用于右缘渐隐 */
function useMoreOnRight(hasRows: boolean) {
  const ref = useRef<HTMLDivElement>(null)
  const [more, setMore] = useState(false)
  useEffect(() => {
    const scroller = ref.current
    if (!scroller || !hasRows) return
    const update = () => {
      setMore(scroller.scrollLeft + scroller.clientWidth < scroller.scrollWidth - 1)
    }
    update()
    scroller.addEventListener('scroll', update, { passive: true })
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update)
    observer?.observe(scroller)
    return () => {
      scroller.removeEventListener('scroll', update)
      observer?.disconnect()
    }
  }, [hasRows])
  return [ref, more] as const
}

export function RetentionTable(props: RetentionTableProps) {
  const captionId = useId()
  const [scrollRef, more] = useMoreOnRight(props.rows.length > 0)
  return (
    <ChartCard
      title={props.title}
      headingLevel={props.headingLevel}
      className={props.className ? `sc-card-wide ${props.className}` : 'sc-card-wide'}
    >
      {props.rows.length > 0 ? (
        // 窄屏横向滚动时可用键盘聚焦后左右滚动（axe scrollable-region-focusable）；分组而非地标，一页多表也不重名
        <div className="sc-scroll-wrap" data-more={more ? '' : undefined}>
          {/* biome-ignore lint/a11y/useSemanticElements: fieldset 是表单分组；这里只需非地标的命名滚动区域 */}
          <div
            ref={scrollRef}
            role="group"
            aria-label={props.title}
            // biome-ignore lint/a11y/noNoninteractiveTabindex: 可滚动区域需要键盘可达
            tabIndex={0}
            className="sc-scroll"
          >
            <table className="sc-retention" aria-describedby={captionId}>
              <caption id={captionId} className="sc-sr-only">
                {props.title}
              </caption>
              <thead>
                <tr>
                  <th scope="col" className="sc-retention-cohort">
                    {props.cohortHeader}
                  </th>
                  <th scope="col" className="sc-retention-size">
                    {props.sizeHeader}
                  </th>
                  {props.weekHeaders.map((header) => (
                    <th key={header} scope="col">
                      {header}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {props.rows.map((row) => (
                  <tr key={row.cohort}>
                    <th scope="row" className="sc-retention-cohort">
                      {row.cohort}
                    </th>
                    <td className="sc-retention-size">{props.formatSize(row.size)}</td>
                    {props.weekHeaders.map((header, index) => {
                      const ratio = row.weeks[index] ?? null
                      return (
                        <td
                          key={header}
                          className={
                            ratio === null ? 'sc-cell' : `sc-cell sc-cell-${retentionStep(ratio)}`
                          }
                        >
                          {ratio === null ? null : props.formatRatio(ratio)}
                        </td>
                      )
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : (
        <div className="sc-empty-block">{props.emptyText}</div>
      )}
    </ChartCard>
  )
}

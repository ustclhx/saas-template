import { ChartCard, type HeadingLevel } from './chart.tsx'

// 漏斗（从注册到付款）：每一步一行数字和一根相对第一步的横条。文字由调用方传入。

export interface FunnelStep {
  readonly label: string
  /** null 表示这一步的数字还没核实（不是 0），显示 noValue、不画条 */
  readonly value: number | null
  /** 数字后的说明，如「上一步的 62%」 */
  readonly note?: string
}

export interface FunnelCardProps {
  readonly title: string
  readonly steps: readonly FunnelStep[]
  readonly formatValue: (value: number) => string
  /** 第一步为 0（还没人注册）时显示 */
  readonly emptyText: string
  /** 某一步为 null 时显示的文字，默认「—」 */
  readonly noValue?: string
  readonly headingLevel?: HeadingLevel
  readonly className?: string
}

export function FunnelCard(props: FunnelCardProps) {
  const base = props.steps[0]?.value ?? 0
  return (
    <ChartCard
      title={props.title}
      headingLevel={props.headingLevel}
      className={props.className ? `sc-card-wide ${props.className}` : 'sc-card-wide'}
    >
      {base > 0 ? (
        <ol className="sc-funnel">
          {props.steps.map((step) => (
            <li key={step.label} className="sc-funnel-step">
              <div className="sc-funnel-row">
                <span className="sc-funnel-label">{step.label}</span>
                <span className="sc-num sc-strong">
                  {step.value === null ? (props.noValue ?? '—') : props.formatValue(step.value)}
                </span>
                {step.note ? (
                  <span className="sc-num sc-muted sc-funnel-note">{step.note}</span>
                ) : null}
              </div>
              <div aria-hidden="true" className="sc-funnel-track">
                <div
                  className="sc-funnel-bar"
                  style={{
                    width: `${step.value === null ? 0 : Math.min(100, Math.max(0, (step.value / base) * 100))}%`,
                  }}
                />
              </div>
            </li>
          ))}
        </ol>
      ) : (
        <div className="sc-empty-block">{props.emptyText}</div>
      )}
    </ChartCard>
  )
}

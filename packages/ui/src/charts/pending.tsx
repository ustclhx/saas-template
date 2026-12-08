import type { ReactNode } from 'react'

// 待处理条：每项一个链接，显示名称与数量；数量大于 0 时以提醒色标出，读取失败（null）显示调用方给的占位。

export interface PendingItem {
  readonly id: string
  readonly label: string
  /** null：这一项读取失败 */
  readonly count: number | null
  readonly href: string
}

export interface PendingLinkProps {
  readonly item: PendingItem
  readonly className: string
  readonly children: ReactNode
}

export interface PendingStripProps {
  /** 整组的无障碍名称，如「待处理」 */
  readonly label: string
  readonly items: readonly PendingItem[]
  /** 数量读取失败时显示，如「—」 */
  readonly unknownText: string
  readonly formatCount?: (count: number) => string
  /** 自定义链接（如路由的 Link）；默认渲染 <a href> */
  readonly renderLink?: (props: PendingLinkProps) => ReactNode
  readonly className?: string
}

function DefaultLink(props: PendingLinkProps) {
  return (
    <a href={props.item.href} className={props.className}>
      {props.children}
    </a>
  )
}

export function PendingStrip(props: PendingStripProps) {
  const render = props.renderLink ?? DefaultLink
  return (
    <ul
      aria-label={props.label}
      className={props.className ? `sc-pending ${props.className}` : 'sc-pending'}
    >
      {props.items.map((item) => {
        const active = item.count !== null && item.count > 0
        const children = (
          <>
            <span className="sc-muted">{item.label}</span>
            <span
              className={active ? 'sc-pending-count sc-pending-count-active' : 'sc-pending-count'}
            >
              {item.count === null
                ? props.unknownText
                : (props.formatCount?.(item.count) ?? String(item.count))}
            </span>
          </>
        )
        return <li key={item.id}>{render({ item, className: 'sc-pending-item', children })}</li>
      })}
    </ul>
  )
}

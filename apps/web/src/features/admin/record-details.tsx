import {
  Button,
  DataTableCard,
  dataTableCardAction,
  Separator,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from '@saas/ui'
import type { ComponentProps, ReactNode } from 'react'
import { m } from '../../paraglide-admin/messages.js'

/**
 * 后台列表每行的「详情」（admin-charts-console 任务 6.1「编号进详情」）：列表只留付款人、时间、金额和状态，
 * 其余字段放进从右侧滑出的面板。电脑上由最后一列的「详情」按钮打开；手机上整张两行卡片就是入口（`card`，
 * 设计师 2026-12-09）。面板顺序：主要字段、操作表单（children，如退款审核）、其余字段，分隔线下是各类编号
 * （等宽小字、可整段选中复制）。空值一律显示「—」。
 */

export interface RecordDetailItem {
  readonly label: string
  readonly value: ReactNode
}

export type RecordDetailsCard = ComponentProps<typeof DataTableCard>

export function RecordDetails({
  title,
  subtitle,
  recordId,
  description,
  items,
  after,
  ids,
  card,
  children,
}: {
  /** 面板标题，同时是按钮的可读名称的一部分（读屏区分是哪一行） */
  readonly title: string
  /** 能区分记录的补充信息（如时间）与记录编号：加进入口的可读名称，同一付款人同金额的多行也能区分 */
  readonly subtitle: string
  readonly recordId: string
  readonly description?: string
  readonly items: readonly RecordDetailItem[]
  /** 操作表单之后的其余字段 */
  readonly after?: readonly RecordDetailItem[]
  /** 各类编号，空的不显示 */
  readonly ids?: readonly RecordDetailItem[]
  /** 传了就用整张卡片作入口（手机列表），否则是「详情」按钮 */
  readonly card?: RecordDetailsCard | undefined
  readonly children?: ReactNode
}) {
  const shownIds = (ids ?? []).filter((item) => !isEmpty(item.value))
  const name = m.admin_list_details_of({ name: `${title} · ${subtitle} · ${recordId.slice(-6)}` })
  return (
    <Sheet>
      <SheetTrigger
        render={
          card ? (
            <button type="button" aria-label={name} className={dataTableCardAction}>
              <DataTableCard {...card} />
            </button>
          ) : (
            <Button type="button" variant="outline" size="sm" aria-label={name}>
              {m.admin_details()}
            </Button>
          )
        }
      />
      <SheetContent side="right" closeLabel={m.admin_list_close()} className="w-full sm:max-w-lg">
        <SheetHeader>
          <SheetTitle className="break-all">{title}</SheetTitle>
          {description ? <SheetDescription>{description}</SheetDescription> : null}
        </SheetHeader>
        <div className="grid min-h-0 flex-1 content-start gap-4 overflow-y-auto px-4 pb-6">
          <Fields items={items} />
          {children}
          {after?.length ? <Fields items={after} /> : null}
          {shownIds.length ? (
            <>
              <Separator />
              <Fields items={shownIds} code />
            </>
          ) : null}
        </div>
      </SheetContent>
    </Sheet>
  )
}

const isEmpty = (value: ReactNode) => value === null || value === undefined || value === ''

function Fields({ items, code }: { items: readonly RecordDetailItem[]; code?: boolean }) {
  return (
    <dl className="grid gap-3">
      {items.map((item) => (
        <div key={item.label} className="grid gap-0.5">
          <dt className="text-caption text-muted-foreground">{item.label}</dt>
          <dd
            className={
              code ? 'select-all break-all font-mono text-caption' : 'break-words text-body'
            }
          >
            {isEmpty(item.value) ? '—' : item.value}
          </dd>
        </div>
      ))}
    </dl>
  )
}

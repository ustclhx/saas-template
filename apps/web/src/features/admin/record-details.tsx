import {
  Button,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from '@saas/ui'
import type { ReactNode } from 'react'
import { m } from '../../paraglide-admin/messages.js'

/**
 * 账务列表每行的「详情」（admin-charts-console 任务 6.1「编号进详情」）：列表只留付款人、时间、金额和状态，
 * 本地编号、空间编号、平台编号与其余字段放进从右侧滑出的面板，手机上同样整屏可用。
 * 编号等宽显示、可整段选中复制；退款审核的操作表单也放在面板里（children）。
 */

export interface RecordDetailItem {
  readonly label: string
  readonly value: ReactNode
  /** 编号：等宽小字、整段可选 */
  readonly code?: boolean
}

export function RecordDetails({
  title,
  description,
  items,
  children,
}: {
  /** 面板标题，同时是按钮的可读名称的一部分（读屏区分是哪一行） */
  readonly title: string
  readonly description?: string
  readonly items: readonly RecordDetailItem[]
  readonly children?: ReactNode
}) {
  return (
    <Sheet>
      <SheetTrigger
        render={
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-label={m.admin_list_details_of({ name: title })}
          >
            {m.admin_details()}
          </Button>
        }
      />
      <SheetContent side="right" closeLabel={m.admin_list_close()} className="w-full sm:max-w-lg">
        <SheetHeader>
          <SheetTitle className="break-all">{title}</SheetTitle>
          {description ? <SheetDescription>{description}</SheetDescription> : null}
        </SheetHeader>
        <div className="grid min-h-0 flex-1 content-start gap-4 overflow-y-auto px-4 pb-6">
          <dl className="grid gap-3">
            {items.map((item) => (
              <div key={item.label} className="grid gap-0.5">
                <dt className="text-caption text-muted-foreground">{item.label}</dt>
                <dd
                  className={
                    item.code
                      ? 'select-all break-all font-mono text-caption'
                      : 'break-words text-body'
                  }
                >
                  {item.value ?? '—'}
                </dd>
              </div>
            ))}
          </dl>
          {children}
        </div>
      </SheetContent>
    </Sheet>
  )
}

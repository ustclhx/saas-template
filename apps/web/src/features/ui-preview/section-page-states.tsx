import { Button, cn, EmptyState, ErrorState, Skeleton, SkeletonGroup } from '@saas/ui'
import { FileText, Inbox, Plus, SearchX } from '@saas/ui/icons'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { m } from '../../paraglide/messages.js'
import { PreviewSection, Specimen } from './layout.tsx'

// 页面状态（openspec add-ui-state-components 2.3）：与设计稿副本 page-states/Main.dc.html、Mobile.dc.html 的各格一一对应。
// 整页场景画在页面底上，卡片与表格场景画在卡片上；< 640px 时表格改为卡片列表（沿用 Agent 列表手机稿）。

/** 整页框：标题栏 + 内容区，底色为页面底 */
function PageFrame({ action, children }: { action?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex flex-col">
      <div className="flex h-12 items-center justify-between gap-3 border-b px-4 sm:h-13 sm:px-6">
        <h3 className="m-0 font-semibold text-title">{m.ui_preview_states_reports()}</h3>
        {action}
      </div>
      {children}
    </div>
  )
}

function CardHeading({ children }: { children: ReactNode }) {
  return (
    <div className="px-4 pt-4 sm:px-6">
      <h3 className="m-0 font-semibold text-subtitle">{children}</h3>
    </div>
  )
}

/** 表头：桌面为表格列名，手机为列表标题 */
function TableHead({ border }: { border?: boolean }) {
  return (
    <>
      <div
        className={cn(
          'hidden h-10 grid-cols-12 items-center font-medium text-body text-muted-foreground sm:grid',
          border && 'border-t',
        )}
      >
        <span className="col-span-5 px-3">{m.ui_preview_members()}</span>
        <span className="col-span-3 px-3">{m.ui_preview_states_role()}</span>
        <span className="col-span-3 px-3">{m.ui_preview_states_joined()}</span>
      </div>
      <div className="flex h-11 items-center px-4 sm:hidden">
        <h3 className="m-0 font-semibold text-subtitle">{m.ui_preview_members()}</h3>
      </div>
    </>
  )
}

function Chip({ children }: { children: ReactNode }) {
  return (
    <span className="inline-flex h-6 items-center rounded-full bg-chat-fill px-2 font-medium text-caption">
      {children}
    </span>
  )
}

// 骨架宽度取设计稿各行的近似分数，同组各行宽度不同
const TABLE_ROWS = [
  ['w-3/5', 'w-1/2', 'w-7/10'],
  ['w-4/5', 'w-1/3', 'w-3/5'],
  ['w-1/2', 'w-3/5', 'w-7/10'],
  ['w-7/10', 'w-2/5', 'w-1/2'],
  ['w-3/5', 'w-1/2', 'w-2/3'],
] as const
const LIST_ROWS = [
  ['w-1/2', 'w-1/3'],
  ['w-2/3', 'w-1/4'],
  ['w-2/5', 'w-2/5'],
  ['w-3/5', 'w-3/10'],
  ['w-1/2', 'w-3/10'],
] as const

function SkeletonCard({ widths }: { widths: readonly [string, string, string, string] }) {
  return (
    <div className="flex flex-col gap-3 rounded-xl border bg-card p-4 sm:p-6">
      <div className="flex items-center gap-3">
        <Skeleton shape="circle" className="size-9 shrink-0" />
        <div className="flex flex-1 flex-col gap-1.5">
          <Skeleton className={cn('h-4', widths[0])} />
          <Skeleton className={cn('h-3', widths[1])} />
        </div>
      </div>
      <Skeleton className={cn('h-4', widths[2])} />
      <Skeleton className={cn('h-4', widths[3])} />
      <Skeleton shape="block" className="h-24 w-full" />
    </div>
  )
}

export function PageStatesSection() {
  return (
    <PreviewSection
      id="page-states"
      title="EmptyState · Skeleton · ErrorState"
      description={m.ui_preview_states_desc()}
    >
      <EmptySpecimens />
      <SkeletonSpecimens />
      <ErrorSpecimens />
    </PreviewSection>
  )
}

function EmptySpecimens() {
  return (
    <>
      <Specimen wide label={m.ui_preview_states_empty_page()} className="block bg-background p-0">
        <PageFrame>
          <EmptyState
            icon={FileText}
            title={m.ui_preview_states_reports_empty()}
            description={m.ui_preview_states_reports_empty_desc()}
            action={<Button leadingIcon={Plus}>{m.ui_preview_states_new_report()}</Button>}
          />
        </PageFrame>
      </Specimen>
      <Specimen label={m.ui_preview_states_empty_card()} className="block p-0">
        <CardHeading>{m.ui_preview_states_activity()}</CardHeading>
        <EmptyState
          size="inline"
          icon={Inbox}
          title={m.ui_preview_states_activity_empty()}
          description={m.ui_preview_states_activity_empty_desc()}
          action={
            <Button variant="outline" size="sm">
              {m.ui_preview_states_invite()}
            </Button>
          }
        />
      </Specimen>
      <Specimen label={m.ui_preview_states_empty_table()} className="block overflow-hidden p-0">
        <div className="flex flex-wrap gap-2 px-4 py-3 sm:px-3">
          <Chip>{m.ui_preview_states_filter_status()}</Chip>
          <Chip>{m.ui_preview_states_filter_keyword()}</Chip>
        </div>
        <div className="hidden sm:block">
          <TableHead border />
        </div>
        <div className="border-t">
          <EmptyState
            size="inline"
            icon={SearchX}
            title={m.ui_preview_states_members_empty()}
            description={m.ui_preview_states_members_empty_desc()}
            action={
              <Button variant="outline" size="sm">
                {m.ui_preview_states_clear_filters()}
              </Button>
            }
          />
        </div>
      </Specimen>
    </>
  )
}

function SkeletonSpecimens() {
  return (
    <>
      <Specimen
        wide
        label={m.ui_preview_states_skeleton_page()}
        className="block bg-background p-0"
      >
        <SkeletonGroup label={m.ui_preview_states_loading_reports()}>
          <PageFrame action={<Skeleton shape="block" className="h-9 w-24" />}>
            <div className="flex flex-col gap-6 px-4 pt-6 pb-8 sm:px-6">
              <div className="flex flex-col gap-2">
                <Skeleton className="h-5.5 w-55 max-w-3/5" />
                <Skeleton className="h-4 w-90 max-w-full" />
              </div>
              <div className="grid gap-6 sm:grid-cols-2">
                <SkeletonCard widths={['w-9/20', 'w-3/10', 'w-full', 'w-6/7']} />
                <SkeletonCard widths={['w-2/5', 'w-1/4', 'w-15/16', 'w-7/10']} />
              </div>
            </div>
          </PageFrame>
        </SkeletonGroup>
      </Specimen>
      <Specimen label={m.ui_preview_states_skeleton_card()} className="block p-0">
        <SkeletonGroup label={m.ui_preview_states_loading_activity()}>
          <div className="flex flex-col gap-3 p-4 sm:p-6">
            <Skeleton className="h-5 w-2/5" />
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-2/3" />
            <Skeleton className="h-4 w-1/2" />
          </div>
        </SkeletonGroup>
      </Specimen>
      <Specimen label={m.ui_preview_states_skeleton_table()} className="block overflow-hidden p-0">
        <SkeletonGroup label={m.ui_preview_states_loading_members()}>
          <TableHead />
          {/* 桌面：表体 5 行，行高与真实行相同（36px + 1px 分隔线） */}
          <div className="hidden sm:block">
            {TABLE_ROWS.map(([member, role, joined]) => (
              <div
                key={`${member}-${role}-${joined}`}
                className="box-content grid h-9 grid-cols-12 border-t"
              >
                <span className="col-span-5 flex items-center px-3">
                  <Skeleton className={cn('h-4', member)} />
                </span>
                <span className="col-span-3 flex items-center px-3">
                  <Skeleton className={cn('h-4', role)} />
                </span>
                <span className="col-span-3 flex items-center px-3">
                  <Skeleton className={cn('h-4', joined)} />
                </span>
                <span className="col-span-1 flex items-center px-3">
                  <Skeleton className="h-4 w-6" />
                </span>
              </div>
            ))}
          </div>
          {/* 手机：卡片列表，行高 60px */}
          <div className="sm:hidden">
            {LIST_ROWS.map(([first, second]) => (
              <div
                key={`${first}-${second}`}
                className="flex min-h-15 items-center gap-3 border-t px-4 py-3"
              >
                <Skeleton shape="circle" className="size-8 shrink-0" />
                <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                  <Skeleton className={cn('h-4', first)} />
                  <Skeleton className={cn('h-3', second)} />
                </div>
                <Skeleton className="h-4 w-6 shrink-0" />
              </div>
            ))}
          </div>
        </SkeletonGroup>
      </Specimen>
    </>
  )
}

function ErrorSpecimens() {
  // 整页的重试可点击：忙碌 1.5 秒后恢复，演示 busy 态
  const [busy, setBusy] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  const retry = () => {
    setBusy(true)
    timer.current = setTimeout(() => setBusy(false), 1500)
  }
  return (
    <>
      <Specimen wide label={m.ui_preview_states_error_page()} className="block bg-background p-0">
        <PageFrame>
          <ErrorState
            title={m.ui_preview_states_reports_error()}
            description={m.ui_preview_states_reports_error_desc()}
            retry={{ label: m.ui_preview_states_retry(), onRetry: retry, busy }}
          />
        </PageFrame>
      </Specimen>
      <Specimen label={m.ui_preview_states_error_card()} className="block p-0">
        <CardHeading>{m.ui_preview_states_activity()}</CardHeading>
        <ErrorState
          size="inline"
          title={m.ui_preview_states_activity_error()}
          description={m.ui_preview_states_activity_error_desc()}
          retry={{ label: m.ui_preview_states_retry(), onRetry: () => {}, busy: true }}
        />
      </Specimen>
      <Specimen label={m.ui_preview_states_error_table()} className="block overflow-hidden p-0">
        <TableHead />
        <div className="border-t">
          <ErrorState
            size="inline"
            title={m.ui_preview_states_members_error()}
            description={m.ui_preview_states_members_error_desc()}
            retry={{ label: m.ui_preview_states_retry(), onRetry: () => {} }}
          />
        </div>
      </Specimen>
      <Specimen wide label={m.ui_preview_states_error_plain()} className="block p-0">
        <ErrorState
          size="inline"
          title={m.ui_preview_states_forbidden()}
          description={m.ui_preview_states_forbidden_desc()}
        />
      </Specimen>
    </>
  )
}

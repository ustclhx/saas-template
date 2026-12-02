// 模板新增（openspec add-ui-state-components，设计稿 D5：docs/design-system/prototypes/page-states/，取值以 Spec 画板为准）：
// 页面状态组件。EmptyState 与 ErrorState 结构相同（图标容器、一句话、说明、至多一个操作），Skeleton 为装饰性占位，
// SkeletonGroup 是向读屏报告「加载中」的容器。文案全部由调用方传入，没有默认值；只用现有 token，不新增 token。
import { RotateCw } from 'lucide-react'
import type { ReactElement, ReactNode } from 'react'
import { type IconComponent, useIcons } from '../lib/icon-context.tsx'
import { cn } from '../lib/utils.ts'
import { Button } from './button.tsx'

type StateSize = 'page' | 'inline'

// page：上下 64、左右 24，390 宽收为 48 / 16；inline：上下 32、左右 16（卡片与表格内）
const layout = {
  page: {
    root: 'px-4 py-12 sm:px-6 sm:py-16',
    // 图标容器 48px、圆角 12，图标 24px
    icon: 'size-12 rounded-xl',
    iconSize: 24,
    title: 'mt-4 text-title',
    description: 'max-w-sm',
    action: 'mt-5',
  },
  inline: {
    root: 'px-4 py-8',
    icon: 'size-9 rounded-lg',
    iconSize: 18,
    title: 'mt-3 text-subtitle',
    description: 'max-w-xs',
    action: 'mt-4',
  },
} as const

// 空状态的操作由调用方传入：卡片内在桌面为 32px（size="sm"），390 宽统一抬到默认尺寸（36px 高、左右 16）
const inlineEmptyAction = 'max-sm:*:data-[slot=button]:h-9 max-sm:*:data-[slot=button]:px-4'

interface StateLayoutProps {
  readonly size: StateSize
  readonly icon?: IconComponent | undefined
  readonly tone: 'muted' | 'destructive'
  readonly title: string
  readonly description?: ReactNode
  readonly action?: ReactNode
  readonly actionClassName?: string
  readonly role?: 'alert'
  readonly slot: string
}

function StateLayout({
  size,
  icon: Icon,
  tone,
  title,
  description,
  action,
  actionClassName,
  role,
  slot,
}: StateLayoutProps) {
  const styles = layout[size]
  // 整页标题为二级标题，卡片与表格内为三级标题，与所在区块的标题层级衔接
  const Title = size === 'page' ? 'h2' : 'h3'
  return (
    <div
      data-slot={slot}
      data-size={size}
      role={role}
      className={cn('flex min-w-0 flex-col items-center text-center', styles.root)}
    >
      {Icon ? (
        // 底色用 --chat-fill（前景色 6% 叠在所处表面上）：深色下 --muted 比卡片暗，不能用
        <span
          aria-hidden="true"
          className={cn(
            'flex shrink-0 items-center justify-center bg-chat-fill',
            tone === 'destructive' ? 'text-destructive' : 'text-muted-foreground',
            styles.icon,
          )}
        >
          <Icon size={styles.iconSize} strokeWidth={1.5} />
        </span>
      ) : null}
      <Title className={cn('m-0 font-semibold text-foreground', Icon && styles.title)}>
        {title}
      </Title>
      {description ? (
        <p className={cn('m-0 mt-1 text-body text-muted-foreground', styles.description)}>
          {description}
        </p>
      ) : null}
      {action ? <div className={cn(styles.action, actionClassName)}>{action}</div> : null}
    </div>
  )
}

interface EmptyStateProps {
  /** 一句话说明为什么空，如「还没有报告」「没有符合条件的成员」 */
  readonly title: string
  /** 下一步做什么；需要次要链接时写在这里 */
  readonly description?: ReactNode
  /** 图标组件（如 lucide 的 FileText），容器与尺寸由组件决定 */
  readonly icon?: IconComponent
  /**
   * 唯一的操作，通常为 `Button`：首次使用的整页空为主要按钮，卡片与表格内为
   * `variant="outline" size="sm"`；筛选无结果一律为描边的「清除筛选」
   */
  readonly action?: ReactElement
  /** `page`（默认）整页；`inline` 卡片或表格内 */
  readonly size?: StateSize
}

/** 空状态：图标、一句话与至多一个主操作 */
function EmptyState({ title, description, icon, action, size = 'page' }: EmptyStateProps) {
  return (
    <StateLayout
      slot="empty-state"
      size={size}
      icon={icon}
      tone="muted"
      title={title}
      description={description}
      action={action}
      {...(size === 'inline' ? { actionClassName: inlineEmptyAction } : {})}
    />
  )
}

interface SkeletonProps {
  /** 尺寸与布局由调用方用 token 工具类决定，如 `h-4 w-2/3` */
  readonly className?: string
  /** `line`（默认，圆角 6）文字行；`block`（圆角 8）按钮、图片、图表；`circle` 头像与图标 */
  readonly shape?: 'line' | 'block' | 'circle'
}

const skeletonShapes = {
  line: 'rounded-md',
  block: 'rounded-lg',
  circle: 'rounded-full',
} as const

/**
 * 骨架块：纯装饰，对读屏隐藏，由 `SkeletonGroup` 报告加载中。
 * 脉冲只在 motion-safe 下生效（2 秒），系统开启减少动态效果时为静止底色，SSR 首帧即生效。
 */
function Skeleton({ className, shape = 'line' }: SkeletonProps) {
  return (
    <span
      aria-hidden="true"
      data-slot="skeleton"
      data-shape={shape}
      className={cn('block bg-active motion-safe:animate-pulse', skeletonShapes[shape], className)}
    />
  )
}

interface SkeletonGroupProps {
  /** 读屏读到的加载说明，如「正在加载报告」 */
  readonly label: string
  /** 按最终布局摆放的骨架；表格可保留真实表头 */
  readonly children: ReactNode
}

/** 加载容器：`role="status"` 与 `aria-busy`，`label` 作为可读名称并播报一次 */
function SkeletonGroup({ label, children }: SkeletonGroupProps) {
  return (
    <div data-slot="skeleton-group" role="status" aria-busy="true" aria-label={label}>
      <span className="sr-only">{label}</span>
      {children}
    </div>
  )
}

interface ErrorStateRetry {
  /** 重试按钮文字，如「重试」 */
  readonly label: string
  readonly onRetry: () => void
  /** 重试进行中：按钮转圈并禁用 */
  readonly busy?: boolean
}

interface ErrorStateProps {
  /** 一句话说明什么没读到，如「报告加载失败」 */
  readonly title: string
  readonly description?: ReactNode
  /** 传入时显示重试按钮；重试没有意义时（无权限、已删除）不传 */
  readonly retry?: ErrorStateRetry
  /** `page`（默认）整页；`inline` 卡片或表格内 */
  readonly size?: StateSize
  /** 交互后才出现的错误设为 true，以 `role="alert"` 播报；页面加载时就显示的错误不播报 */
  readonly announce?: boolean
}

/** 错误块：危险色只用在图标上，可选重试 */
function ErrorState({ title, description, retry, size = 'page', announce }: ErrorStateProps) {
  const icons = useIcons()
  return (
    <StateLayout
      slot="error-state"
      size={size}
      icon={icons['circle-alert']}
      tone="destructive"
      title={title}
      description={description}
      {...(announce ? { role: 'alert' as const } : {})}
      action={
        retry ? (
          <Button
            type="button"
            variant="outline"
            // 卡片内在桌面为 32px，390 宽用默认 36px：高度与右侧留白改为默认尺寸的取值（左侧图标留白两者相同）
            {...(size === 'inline'
              ? { size: 'sm' as const, className: 'max-sm:h-9 max-sm:pr-4' }
              : {})}
            leadingIcon={RotateCw}
            loading={retry.busy ?? false}
            onClick={retry.onRetry}
          >
            {retry.label}
          </Button>
        ) : undefined
      }
    />
  )
}

export type { EmptyStateProps, ErrorStateProps, ErrorStateRetry, SkeletonGroupProps, SkeletonProps }
export { EmptyState, ErrorState, Skeleton, SkeletonGroup }

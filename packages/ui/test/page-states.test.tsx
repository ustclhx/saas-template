import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { FileText } from 'lucide-react'
import { renderToString } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Button, EmptyState, ErrorState, Skeleton, SkeletonGroup, UiRoot } from '../src/index.ts'

afterEach(() => cleanup())

describe('EmptyState', () => {
  it('显示图标、一句话与唯一的主操作，没有英文默认文字', () => {
    const { container } = render(
      <UiRoot>
        <EmptyState
          icon={FileText}
          title="还没有报告"
          description="新建第一份报告后，它会出现在这里。"
          action={<Button>新建报告</Button>}
        />
      </UiRoot>,
    )
    expect(screen.getByRole('heading', { level: 2, name: '还没有报告' })).toBeTruthy()
    expect(screen.getAllByRole('button')).toHaveLength(1)
    expect(screen.getByRole('button', { name: '新建报告' })).toBeTruthy()
    // 图标容器对读屏隐藏，且由组件内置
    const icon = container.querySelector('[data-slot="empty-state"] > span[aria-hidden="true"]')
    expect(icon?.className).toContain('bg-chat-fill')
    expect(icon?.querySelector('svg')?.getAttribute('width')).toBe('24')
    expect(container.textContent).toBe('还没有报告新建第一份报告后，它会出现在这里。新建报告')
  })

  it('操作只接受一个元素；inline 使用小号图标与三级标题', () => {
    const { container } = render(
      <EmptyState
        size="inline"
        icon={FileText}
        title="没有符合条件的成员"
        action={
          <Button variant="outline" size="sm">
            清除筛选
          </Button>
        }
      />,
    )
    expect(screen.getByRole('heading', { level: 3, name: '没有符合条件的成员' })).toBeTruthy()
    expect(container.querySelector('svg')?.getAttribute('width')).toBe('18')
    expect(screen.getAllByRole('button')).toHaveLength(1)
    render(
      <EmptyState
        title="空"
        // @ts-expect-error 最多一个操作：不接受按钮数组
        action={[<Button key="a">A</Button>, <Button key="b">B</Button>]}
      />,
    )
    // @ts-expect-error 标题为必填文案，没有默认值
    render(<EmptyState />)
  })
})

describe('ErrorState', () => {
  it('不传重试时不渲染任何按钮，也不播报', () => {
    const { container } = render(
      <ErrorState title="无法查看这份报告" description="它可能已被删除。" />,
    )
    expect(container.querySelector('button')).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
    // 只有图标带危险色
    const icon = container.querySelector('[data-slot="error-state"] > span[aria-hidden="true"]')
    expect(icon?.className).toContain('text-destructive')
    expect(container.querySelector('h2')?.className).not.toContain('destructive')
  })

  it('传入重试时点击调用一次；busy 时按钮忙碌且禁用', () => {
    const onRetry = vi.fn()
    const { rerender } = render(
      <ErrorState title="报告加载失败" retry={{ label: '重试', onRetry }} />,
    )
    const button = screen.getByRole('button', { name: '重试' })
    fireEvent.click(button)
    expect(onRetry).toHaveBeenCalledTimes(1)

    rerender(<ErrorState title="报告加载失败" retry={{ label: '重试', onRetry, busy: true }} />)
    const busy = screen.getByRole('button', { name: '重试' }) as HTMLButtonElement
    expect(busy.disabled).toBe(true)
    expect(busy.getAttribute('aria-busy')).toBe('true')
    fireEvent.click(busy)
    expect(onRetry).toHaveBeenCalledTimes(1)
  })

  it('announce 为 true 时以 role="alert" 播报', () => {
    render(<ErrorState size="inline" title="活动记录加载失败" announce />)
    expect(screen.getByRole('alert').textContent).toContain('活动记录加载失败')
  })

  it('重试文案必填', () => {
    // @ts-expect-error 传入重试时必须给按钮文字
    render(<ErrorState title="失败" retry={{ onRetry: () => {} }} />)
  })
})

describe('Skeleton / SkeletonGroup', () => {
  it('骨架对读屏隐藏，容器带 role="status"、aria-busy 与可读名称', () => {
    const { container } = render(
      <SkeletonGroup label="正在加载报告">
        <Skeleton className="h-4 w-1/2" />
        <Skeleton shape="block" className="h-24" />
        <Skeleton shape="circle" className="size-9" />
      </SkeletonGroup>,
    )
    const group = screen.getByRole('status', { name: '正在加载报告' })
    expect(group.getAttribute('aria-busy')).toBe('true')
    const blocks = container.querySelectorAll('[data-slot="skeleton"]')
    expect(blocks).toHaveLength(3)
    for (const block of blocks) expect(block.getAttribute('aria-hidden')).toBe('true')
    expect([...blocks].map((block) => block.className.match(/rounded-\w+/)?.[0])).toEqual([
      'rounded-md',
      'rounded-lg',
      'rounded-full',
    ])
    // @ts-expect-error 加载说明必填
    render(<SkeletonGroup>x</SkeletonGroup>)
  })

  it('减少动态效果时没有动画类生效：脉冲只挂在 motion-safe 下', () => {
    const { container } = render(<Skeleton className="h-4" />)
    const classes = (container.firstElementChild as HTMLElement).className.split(/\s+/)
    // motion-safe: 编译为 @media (prefers-reduced-motion: no-preference)，系统开启减少动态效果时整条规则不生效
    expect(classes).toContain('motion-safe:animate-pulse')
    expect(classes.filter((name) => /(^|:)animate-/.test(name))).toEqual([
      'motion-safe:animate-pulse',
    ])
    expect(classes).toContain('bg-active')
  })
})

describe('SSR', () => {
  it('三个组件在服务端渲染不报错', () => {
    const html = renderToString(
      <UiRoot>
        <EmptyState title="还没有报告" action={<Button>新建报告</Button>} />
        <SkeletonGroup label="正在加载">
          <Skeleton className="h-4" />
        </SkeletonGroup>
        <ErrorState title="加载失败" retry={{ label: '重试', onRetry: () => {}, busy: true }} />
      </UiRoot>,
    )
    expect(html).toContain('data-slot="empty-state"')
    expect(html).toContain('role="status"')
    expect(html).toContain('motion-safe:animate-pulse')
    expect(html).toContain('aria-busy="true"')
  })
})
